// Applies the block list (data/aws/blocklist.json, written by the web process)
// to the network ACLs somebody tagged for it (ACL_TAG): one deny for each
// blocked address, inbound and outbound. A network ACL is stateless, so both
// directions are denied. No other ACL is looked at, and the IAM policy
// (deploy/iam/status-blocklist.json) lets it change no other.
//
// It works in the rule numbers BLOCK_RULES of each direction and changes only
// what the list has a record of. A deny is created for an address on the list;
// a deny is removed for an address the list let go (unblocked, run out, or
// refused by the guard rails now). Everything else in those numbers is left as
// it is and reported: an entry of another kind (`foreign`), and a deny of an
// address the list never held (`unowned`: a rule somebody made by hand stays).
// Without a list file it does nothing at all: a console that never blocked
// anything never asks AWS about an ACL.
import { EC2Client, DescribeNetworkAclsCommand, CreateNetworkAclEntryCommand, DeleteNetworkAclEntryCommand } from '@aws-sdk/client-ec2';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { inRange, ipv4, is, knowsOurs, validNeverBlock, REGION } from '../shared/egress.js';
import { activeBlocks, blockRefusal, liftedAddresses, readBlocklist, readBlockState, ACL_TAG, BLOCK_RULES, MAX_BLOCKS } from '../shared/blocklist.js';

// A full pass at most this often, and at once when the list changed.
export const PASS_MS = 10 * 60_000;

const iso = (ms) => new Date(ms).toISOString();
const name = (e) => (typeof e?.name === 'string' && e.name ? e.name : 'Error');
const unique = (list) => [...new Set(list)];
const managed = (e) => Number.isInteger(e?.RuleNumber) && e.RuleNumber >= BLOCK_RULES.first && e.RuleNumber <= BLOCK_RULES.last;
// The address an entry denies, when it is of the kind the console makes: deny, every protocol, one IPv4 address. Anything else is null.
export const deniedAddress = (e) => (e?.RuleAction === 'deny' && e.Protocol === '-1' && !e.Ipv6CidrBlock && typeof e.CidrBlock === 'string' && e.CidrBlock.endsWith('/32') ? ipv4(e.CidrBlock.slice(0, -3)) : null);
// Whether an entry lets the address through: an allow whose IPv4 range holds it, whatever its protocol and ports.
const allows = (e, address) => {
  const m = e?.RuleAction === 'allow' && typeof e.CidrBlock === 'string' ? /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(e.CidrBlock) : null;
  return !!m && !!ipv4(m[1]) && Number(m[2]) <= 32 && inRange(address, e.CidrBlock);
};

// What to do to one ACL, without doing it: the entries in the rule numbers of
// each direction, sorted, against what the list says. Pure.
//   wanted    addresses to have denied          lift   addresses the list let go: their denies are the console's to remove
//   listed    other addresses on the list (left as they are)        create  false: put nothing in place (lifting only)
// The plan:
//   inbound, outbound  wanted addresses already denied there (adopted as they are, whatever their number)
//   remove    [{ number, egress, address }] for the addresses to lift
//   create    [{ number, egress, address }], each at the lowest free number
//   foreign   [{ number, direction }]: anything there that is not a deny of one address. Left alone.
//   unowned   [{ number, direction, address }]: a deny of an address the list has no record of. Left alone.
//   full      [{ egress, address }]: wanted, and no free number
//   shadowed  [{ egress, address }]: denied, or about to be, behind a lower-numbered entry that allows the address: not in effect
export function planAcl(entries, { wanted = [], lift = [], listed = [], create = true } = {}) {
  const plan = { inbound: [], outbound: [], remove: [], create: [], foreign: [], unowned: [], full: [], shadowed: [] };
  for (const egress of [false, true]) {
    const direction = egress ? 'outbound' : 'inbound';
    const all = (Array.isArray(entries) ? entries : []).filter((e) => e?.Egress === egress && Number.isInteger(e.RuleNumber)).sort((a, b) => a.RuleNumber - b.RuleNumber);
    const mine = all.filter(managed), used = new Set(mine.map((e) => e.RuleNumber)), at = new Map();
    for (const e of mine) {
      const address = deniedAddress(e);
      if (!address) plan.foreign.push({ number: e.RuleNumber, direction });
      else if (wanted.includes(address)) { plan[direction].push(address); if (!at.has(address)) at.set(address, e.RuleNumber); }
      else if (lift.includes(address)) { plan.remove.push({ number: e.RuleNumber, egress, address }); used.delete(e.RuleNumber); }
      else if (!listed.includes(address)) plan.unowned.push({ number: e.RuleNumber, direction, address });
    }
    for (const address of create ? wanted : []) {
      if (plan[direction].includes(address)) continue;
      let number = BLOCK_RULES.first;
      while (used.has(number)) number++;
      if (number > BLOCK_RULES.last) { plan.full.push({ egress, address }); continue; }
      used.add(number); at.set(address, number);
      plan.create.push({ number, egress, address });
    }
    // The first rule that matches decides: a deny behind an allow of the same address does nothing.
    for (const [address, number] of at) if (all.some((e) => e.RuleNumber < number && allows(e, address))) plan.shadowed.push({ egress, address });
    plan[direction] = unique(plan[direction]);
  }
  return plan;
}

export function createAwsBlocklist({ dataDir, clock = Date.now, ec2 = (region) => new EC2Client({ region }), neverBlock = () => [], log = () => {} }) {
  const path = join(dataDir, 'aws', 'blocklist.json'), statePath = join(dataDir, 'aws', 'blocklist-state.json');
  let running = false, last = 0, lastSeq = null;
  async function tick() {
    if (running) return;
    // No list, or a file that is not one: nothing is asked of AWS and nothing is changed.
    const list = readBlocklist(readJSON(path));
    if (!list) return;
    if (list.seq === lastSeq && clock() - last < PASS_MS) return;
    running = true; last = clock(); lastSeq = list.seq;
    const state = { at: iso(clock()), seq: list.seq, regions: [], errors: [], refused: [] };
    try {
      const now = clock(), inventory = readJSON(join(dataDir, 'aws', 'inventory.json')), before = readBlockState(readJSON(statePath));
      let never = null;
      try { never = validNeverBlock(neverBlock()); } catch { /* cannot be read: said below */ }
      // The cap holds here too: the oldest twelve are applied, whatever the file holds.
      const active = activeBlocks(list, now).sort((a, b) => a.addedAt.localeCompare(b.addedAt)), applied = active.slice(0, MAX_BLOCKS), over = active.slice(MAX_BLOCKS).map((b) => b.address);
      if (over.length) state.errors.push('TooManyBlocks');
      // Putting a deny in place needs to know what is ours: a whole, current inventory and a
      // never-block list that can be read. Without them nothing is put in place, and what is on the
      // list and already denied stays as it is. Lifting needs neither: what the list let go is removed.
      const sure = knowsOurs(inventory, now) && never !== null;
      if (!sure && active.length) state.errors.push(never === null ? 'NeverBlockUnreadable' : 'InventoryIncomplete');
      // The guard rails once more, as they stand now: an address that has become ours, or was put on the never-block list, is lifted.
      if (sure) state.refused = applied.filter((b) => blockRefusal(b.address, { inventory, neverBlock: never, now })).map((b) => b.address);
      if (state.refused.length) state.errors.push('AddressRefused');
      const wanted = applied.map((b) => b.address).filter((a) => !state.refused.includes(a));
      const lift = unique([...liftedAddresses(list, now), ...state.refused]).filter((a) => !wanted.includes(a) && !over.includes(a));
      // Every region with something running, and any other the pass before left a record of: one it could not read, or one with a deny in place.
      const regions = unique([...(Array.isArray(inventory?.instances) ? inventory.instances : []).filter((i) => i?.state === 'running').map((i) => i.region),
        ...(before?.regions || []).filter((r) => !r.read || r.acls.some((a) => a.inbound.length || a.outbound.length)).map((r) => r.region)]).filter((r) => is(REGION, r)).sort();
      for (const region of regions) {
        const client = ec2(region), found = [];
        try {
          let token;
          do {
            // Only the ACLs tagged for the block list are asked for: no other is looked at.
            const r = await client.send(new DescribeNetworkAclsCommand({ Filters: [{ Name: `tag:${ACL_TAG.key}`, Values: [ACL_TAG.value] }], NextToken: token, MaxResults: 100 }), { abortSignal: AbortSignal.timeout(20_000) });
            found.push(...(r.NetworkAcls || [])); token = r.NextToken;
          } while (token);
        } catch (e) {
          // A region that could not be read keeps its record: what was in place there is in place until a pass has seen otherwise.
          state.regions.push({ region, read: false, errors: [name(e)], acls: (before?.regions.find((r) => r.region === region)?.acls || []).map((a) => ({ ...a, errors: [] })) });
          continue;
        }
        const entry = { region, read: true, errors: [], acls: [] };
        state.regions.push(entry);
        // And only those that carry the tag are touched, whatever the answer holds.
        for (const acl of found.filter((a) => (a.Tags || []).some((t) => t?.Key === ACL_TAG.key && t.Value === ACL_TAG.value)).sort((a, b) => String(a.NetworkAclId).localeCompare(String(b.NetworkAclId)))) {
          const plan = planAcl(acl.Entries, { wanted, lift, listed: over, create: sure }), errors = [];
          // What is denied there, by direction, as each call lands: a deny that could not be removed is still in place, and on record as that.
          const present = Object.fromEntries([false, true].map((egress) => [egress, [...plan[egress ? 'outbound' : 'inbound'], ...plan.remove.filter((x) => x.egress === egress).map((x) => x.address)]]));
          // One entry failing does not stop the next, nor the next ACL.
          const attempt = async (command, done) => { try { await client.send(command, { abortSignal: AbortSignal.timeout(20_000) }); done(); } catch (e) { errors.push(name(e)); } };
          for (const egress of [false, true]) {
            for (const r of plan.remove.filter((x) => x.egress === egress)) await attempt(new DeleteNetworkAclEntryCommand({ NetworkAclId: acl.NetworkAclId, RuleNumber: r.number, Egress: egress }),
              () => present[egress].splice(present[egress].indexOf(r.address), 1));
            for (const c of plan.create.filter((x) => x.egress === egress)) await attempt(new CreateNetworkAclEntryCommand({ NetworkAclId: acl.NetworkAclId, RuleNumber: c.number, Egress: egress,
              Protocol: '-1', RuleAction: 'deny', CidrBlock: `${c.address}/32` }), () => present[egress].push(c.address));
          }
          if (plan.full.length) errors.push('NoFreeRuleNumber');
          // "In place" means in effect: a deny behind a rule that allows the address is there and does nothing.
          if (plan.shadowed.length) errors.push('ShadowedByLowerRule');
          const effective = (egress) => unique(present[egress]).filter((a) => !plan.shadowed.some((s) => s.egress === egress && s.address === a)).sort();
          entry.acls.push({ id: acl.NetworkAclId, vpcId: acl.VpcId || null, inbound: effective(false), outbound: effective(true), foreign: plan.foreign, unowned: plan.unowned, errors: unique(errors) });
        }
      }
      // Every region was read and none has a network ACL tagged for the list: there is nowhere to put what is on it.
      // (With no region to look at, nothing was looked at: that is not said.)
      if (wanted.length && state.regions.length && state.regions.every((r) => r.read) && !state.regions.some((r) => r.acls.length)) state.errors.push('NoTaggedNetworkAcl');
    } catch (e) {
      // A pass that broke off read nothing of the regions it did not reach: their record stays, as not read.
      const before = readBlockState(readJSON(statePath));
      for (const r of before?.regions || []) if (!state.regions.some((x) => x.region === r.region)) state.regions.push({ ...r, read: false, errors: [], acls: r.acls.map((a) => ({ ...a, errors: [] })) });
      state.errors.push(name(e));
      throw e;
    } finally {
      state.at = iso(clock());
      try { writeAtomic(statePath, JSON.stringify(state), 0o600); } catch (e) { log(`aws blocklist: state not written: ${name(e)}`); }
      const acls = state.regions.flatMap((r) => r.acls || []);
      log(`aws blocklist: seq ${state.seq}, ${acls.length} tagged network ACLs in ${state.regions.length} regions, ${state.errors.length + state.regions.reduce((n, r) => n + r.errors.length, 0) + acls.reduce((n, a) => n + a.errors.length, 0)} errors`);
      running = false;
    }
  }
  return { tick };
}
