// Applies the block list (data/aws/blocklist.json, written by the web process)
// to the network ACLs: one deny for each blocked address, inbound and outbound,
// on every network ACL of every region the account runs instances in. A network
// ACL is stateless, so both directions are denied.
//
// It owns the rule numbers BLOCK_RULES in each direction and nothing else: no
// entry outside them is ever created, changed or deleted, and inside them only
// what is one of its own (deny, all protocols, one IPv4 address). Without a
// list file it does nothing at all: a console that never blocked anything never
// touches an ACL. Needs deploy/iam/status-blocklist.json.
import { EC2Client, DescribeNetworkAclsCommand, CreateNetworkAclEntryCommand, DeleteNetworkAclEntryCommand } from '@aws-sdk/client-ec2';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { ipv4, knowsOurs, validNeverBlock } from '../shared/egress.js';
import { activeBlocks, blockRefusal, readBlocklist, readBlockState, BLOCK_RULES } from '../shared/blocklist.js';

// A full pass at most this often, and at once when the list changed.
export const PASS_MS = 10 * 60_000;

const iso = (ms) => new Date(ms).toISOString();
const name = (e) => (typeof e?.name === 'string' && e.name ? e.name : 'Error');
const unique = (list) => [...new Set(list)];
const managed = (e) => Number.isInteger(e?.RuleNumber) && e.RuleNumber >= BLOCK_RULES.first && e.RuleNumber <= BLOCK_RULES.last;
// The address an entry denies, when it is one of ours to manage: deny, every protocol, one IPv4 address. Anything else is null.
export const deniedAddress = (e) => (e?.RuleAction === 'deny' && e.Protocol === '-1' && !e.Ipv6CidrBlock && typeof e.CidrBlock === 'string' && e.CidrBlock.endsWith('/32') ? ipv4(e.CidrBlock.slice(0, -3)) : null);

// What to do to one ACL, without doing it: the entries of the managed range in
// each direction, sorted, against the addresses wanted. Pure.
//   adopted   wanted addresses already denied (left as they are, whatever their number)
//   remove    our kind of deny for an address that is not wanted: [{ number, egress, address }]
//   create    [{ number, egress, address }], each at the lowest free number of the range
//   foreign   anything else found in the range: [{ number, direction }], left alone
//   full      wanted addresses there is no free number for: [{ egress, address }]
export function planAcl(entries, wanted) {
  const plan = { inbound: [], outbound: [], remove: [], create: [], foreign: [], full: [] };
  for (const egress of [false, true]) {
    const direction = egress ? 'outbound' : 'inbound';
    const mine = (Array.isArray(entries) ? entries : []).filter((e) => e?.Egress === egress && managed(e)).sort((a, b) => a.RuleNumber - b.RuleNumber);
    const used = new Set(mine.map((e) => e.RuleNumber));
    for (const e of mine) {
      const address = deniedAddress(e);
      if (!address) plan.foreign.push({ number: e.RuleNumber, direction });
      else if (wanted.includes(address)) plan[direction].push(address);
      else { plan.remove.push({ number: e.RuleNumber, egress, address }); used.delete(e.RuleNumber); }
    }
    for (const address of wanted) {
      if (plan[direction].includes(address)) continue;
      let number = BLOCK_RULES.first;
      while (used.has(number)) number++;
      if (number > BLOCK_RULES.last) { plan.full.push({ egress, address }); continue; }
      used.add(number);
      plan.create.push({ number, egress, address });
    }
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
      const inventory = readJSON(join(dataDir, 'aws', 'inventory.json')), before = readBlockState(readJSON(statePath));
      // Without a whole, current inventory nobody can say which addresses are ours, nor which
      // regions there are; nor without a never-block list that can be read. Nothing is changed
      // then (a deny is not lifted because a file could not be read), and what was found last stays on record.
      let never = null;
      try { never = validNeverBlock(neverBlock()); } catch { /* handled below */ }
      if (!knowsOurs(inventory, clock()) || !never) { Object.assign(state, { regions: before?.regions || [], errors: [never ? 'InventoryIncomplete' : 'NeverBlockUnreadable'] }); return; }
      // The guard rails once more, as they stand now: an address that has become ours, or was put on the never-block list, is lifted.
      const wanted = [];
      for (const b of activeBlocks(list, clock())) (blockRefusal(b.address, { inventory, neverBlock: never, now: clock() }) ? state.refused : wanted).push(b.address);
      if (state.refused.length) state.errors.push('AddressRefused');
      // Every region with something running, and any other where the last pass left a deny in place.
      const regions = unique([...inventory.instances.filter((i) => i?.state === 'running' && typeof i.region === 'string').map((i) => i.region),
        ...(before?.regions || []).filter((r) => r.acls.some((a) => a.inbound.length || a.outbound.length)).map((r) => r.region)]).sort();
      for (const region of regions) {
        const entry = { region, acls: [], errors: [] };
        state.regions.push(entry);
        const client = ec2(region), found = [];
        try {
          let token;
          do {
            const r = await client.send(new DescribeNetworkAclsCommand({ NextToken: token, MaxResults: 100 }), { abortSignal: AbortSignal.timeout(20_000) });
            found.push(...(r.NetworkAcls || [])); token = r.NextToken;
          } while (token);
        } catch (e) { entry.errors.push(name(e)); continue; }
        for (const acl of found.sort((a, b) => String(a.NetworkAclId).localeCompare(String(b.NetworkAclId)))) {
          const plan = planAcl(acl.Entries, wanted), errors = [];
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
          entry.acls.push({ id: acl.NetworkAclId, vpcId: acl.VpcId || null, inbound: unique(present.false).sort(), outbound: unique(present.true).sort(), foreign: plan.foreign, errors: unique(errors) });
        }
      }
    } catch (e) {
      state.errors.push(name(e));
      throw e;
    } finally {
      state.at = iso(clock());
      try { writeAtomic(statePath, JSON.stringify(state), 0o600); } catch (e) { log(`aws blocklist: state not written: ${name(e)}`); }
      const acls = state.regions.flatMap((r) => r.acls || []);
      log(`aws blocklist: seq ${state.seq}, ${acls.length} network ACLs in ${state.regions.length} regions, ${state.errors.length + state.regions.reduce((n, r) => n + r.errors.length, 0) + acls.reduce((n, a) => n + a.errors.length, 0)} errors`);
      running = false;
    }
  }
  return { tick };
}
