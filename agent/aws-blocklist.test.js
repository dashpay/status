import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwsBlocklist, deniedAddress, planAcl, PASS_MS } from './aws-blocklist.js';
import { placed, ACL_TAG, BLOCK_RULES, MAX_BLOCKS } from '../shared/blocklist.js';
import { readJSON, writeAtomic } from '../shared/settings.js';

const now = Date.parse('2026-12-02T12:00:00Z'), at = new Date(now).toISOString(), DAY = 86400_000;
const taker = '203.0.113.7', other = '203.0.113.8', stranger = '198.51.100.99';
const rule = (number, egress, more = {}) => ({ RuleNumber: number, Egress: egress, Protocol: '-1', RuleAction: 'deny', CidrBlock: `${taker}/32`, ...more });
const pair = (number, address = taker) => [rule(number, false, { CidrBlock: `${address}/32` }), rule(number, true, { CidrBlock: `${address}/32` })];
// What every network ACL has: allow everything at 100, and the deny nobody can remove, for IPv4 and IPv6.
const defaults = () => [false, true].flatMap((egress) => [rule(100, egress, { RuleAction: 'allow', CidrBlock: '0.0.0.0/0' }), rule(101, egress, { RuleAction: 'allow', CidrBlock: undefined, Ipv6CidrBlock: '::/0' }),
  rule(32767, egress, { CidrBlock: '0.0.0.0/0' }), rule(32768, egress, { CidrBlock: undefined, Ipv6CidrBlock: '::/0' })]);
const TAGGED = [{ Key: 'Name', Value: 'testnet' }, { Key: ACL_TAG.key, Value: ACL_TAG.value }];
// An ACL somebody tagged for the block list, unless `tags` says otherwise.
const acl = (id, entries = [], tags = TAGGED) => ({ NetworkAclId: `acl-0000000${id}`, VpcId: `vpc-0000000${id}`, Tags: tags, Entries: [...defaults(), ...entries] });
const who = { id: 9920871, login: 'ktechmidas' };
const block = (address, more = {}) => ({ address, addedAt: at, by: who, reason: 'takes blocks from eleven nodes', incident: null, expiresAt: new Date(now + 30 * DAY).toISOString(), ...more });
const lift = (address, more = {}) => ({ address, at, by: who, ...more });
const instance = (region, n = 1, more = {}) => ({ region, id: `i-000000000000000${n}`, state: 'running', publicIp: `198.51.100.${n}`, privateIp: `10.0.0.${n}`, ...more });

// EC2 as far as network ACLs go: it keeps the entries, answers the tag filter or a question by id, and `calls` is every request
// in order (for a look by id, the id). `everything`: an account that answers with ACLs the filter did not ask for.
function account(acls, { fail = () => null, pageSize = 100, everything = false } = {}) {
  const calls = [];
  const ec2 = (region) => ({ send: async (command, options) => {
    const op = command.constructor.name.replace(/Command$/, ''), input = command.input;
    calls.push([region, op, op === 'DescribeNetworkAcls' ? (input.NetworkAclIds?.join(',') ?? input.NextToken ?? null) : `${input.NetworkAclId} ${input.Egress ? 'out' : 'in'} ${input.RuleNumber}${input.CidrBlock ? ` ${input.RuleAction} ${input.Protocol} ${input.CidrBlock}` : ''}`]);
    assert.ok(options.abortSignal instanceof AbortSignal);
    const failure = fail(region, op, input);
    if (failure) throw Object.assign(new Error('a message with details that must not be kept'), { name: failure });
    if (op === 'DescribeNetworkAcls' && input.NetworkAclIds) {
      // By id, any ACL is read, tagged or not: reading is not bound to the tag. One that does not exist is an error, as at AWS.
      assert.deepEqual([input.Filters, input.NetworkAclIds.length], [undefined, 1], 'one ACL, asked for by its id alone');
      const byId = (acls[region] || []).filter((a) => input.NetworkAclIds.includes(a.NetworkAclId));
      if (!byId.length) throw Object.assign(new Error('The networkAcl ID does not exist'), { name: 'InvalidNetworkAclID.NotFound' });
      return { NetworkAcls: structuredClone(byId) };
    }
    if (op === 'DescribeNetworkAcls') {
      assert.deepEqual(input.Filters, [{ Name: 'tag:DashStatusBlocklist', Values: ['managed'] }], 'only the tagged ACLs are asked for');
      const mine = (acls[region] || []).filter((a) => everything || a.Tags.some((t) => t.Key === 'DashStatusBlocklist' && t.Value === 'managed')), from = Number(input.NextToken || 0);
      return { NetworkAcls: structuredClone(mine.slice(from, from + pageSize)), NextToken: from + pageSize < mine.length ? String(from + pageSize) : undefined };
    }
    const target = (acls[region] || []).find((a) => a.NetworkAclId === input.NetworkAclId), at_ = target.Entries.findIndex((e) => e.RuleNumber === input.RuleNumber && e.Egress === input.Egress);
    // What the IAM policy does: an ACL without the tag cannot be changed.
    if (!target.Tags.some((t) => t.Key === 'DashStatusBlocklist' && t.Value === 'managed')) throw Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation' });
    if (op === 'CreateNetworkAclEntry') {
      if (at_ >= 0) throw Object.assign(new Error('exists'), { name: 'NetworkAclEntryAlreadyExists' });
      target.Entries.push({ RuleNumber: input.RuleNumber, Egress: input.Egress, Protocol: input.Protocol, RuleAction: input.RuleAction, CidrBlock: input.CidrBlock });
    } else if (op === 'DeleteNetworkAclEntry') {
      if (at_ < 0) throw Object.assign(new Error('missing'), { name: 'InvalidNetworkAclEntry.NotFound' });
      target.Entries.splice(at_, 1);
    } else throw new Error(`a call the block list has no business making: ${op}`);
    return {};
  } });
  const low = (region, n) => acls[region][n].Entries.filter((e) => e.RuleNumber <= BLOCK_RULES.last).map((e) => `${e.Egress ? 'out' : 'in'} ${e.RuleNumber} ${e.RuleAction} ${e.CidrBlock}`).sort();
  return { ec2, calls, low, changes: () => calls.filter((c) => c[1] !== 'DescribeNetworkAcls').map((c) => `${c[1].replace('NetworkAclEntry', '')} ${c[2]}`) };
}
function fixture(t, { blocks, lifted = [], seq = 1, inventory = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aws-blocklist-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const scanned = (more = {}, when = now) => writeAtomic(join(dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: new Date(when).toISOString(), errors: [], instances: [instance('us-west-2')], addresses: [], natGateways: [], ...more }));
  scanned(inventory);
  const list = (next, n, gone = []) => writeAtomic(join(dataDir, 'aws', 'blocklist.json'), JSON.stringify({ schemaVersion: 1, seq: n, updatedAt: at, blocks: next, lifted: gone }));
  if (blocks) list(blocks, seq, lifted);
  return { dataDir, list, scanned, state: () => readJSON(join(dataDir, 'aws', 'blocklist-state.json')) };
}
const pass = (f, aws, more = {}) => createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2, ...more }).tick();

test('without a list the console asks nothing of AWS and changes nothing', async (t) => {
  const f = fixture(t), aws = account({ 'us-west-2': [acl(1, pair(10))] });
  await pass(f, aws);
  assert.deepEqual([aws.calls, existsSync(join(f.dataDir, 'aws', 'blocklist-state.json'))], [[], false], 'not one call, and no state written');
  // A file that is not a list is no list: it blocks nothing and, above all, unblocks nothing.
  for (const damaged of ['', '{', '[]', '{"schemaVersion":2,"seq":1,"blocks":[]}', '{"schemaVersion":1,"seq":"1","blocks":[]}', '{"schemaVersion":1,"seq":1}', '{"schemaVersion":1,"seq":1,"blocks":[],"lifted":"x"}']) {
    writeAtomic(join(f.dataDir, 'aws', 'blocklist.json'), damaged);
    await pass(f, aws);
  }
  assert.deepEqual([aws.calls, aws.low('us-west-2', 0)], [[], [`in 10 deny ${taker}/32`, `out 10 deny ${taker}/32`]]);
});

test('one address: a rule somebody made by hand is adopted as it is, and a tagged ACL without it gets both directions', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], seq: 7 });
  const aws = account({ 'us-west-2': [acl(1, pair(10)), acl(2)] });
  const logs = [];
  await pass(f, aws, { log: (line) => logs.push(line) });
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null],
    ['us-west-2', 'CreateNetworkAclEntry', `acl-00000002 in 1 deny -1 ${taker}/32`], ['us-west-2', 'CreateNetworkAclEntry', `acl-00000002 out 1 deny -1 ${taker}/32`]],
  'nothing is done to the ACL that has it at rule 10; the other gets the lowest free number, inbound then outbound');
  assert.deepEqual(f.state(), { at, seq: 7, errors: [], refused: [], lifted: [], regions: [{ region: 'us-west-2', read: true, errors: [], acls: [
    { id: 'acl-00000001', vpcId: 'vpc-00000001', inbound: [taker], outbound: [taker], foreign: [], unowned: [], errors: [] },
    { id: 'acl-00000002', vpcId: 'vpc-00000002', inbound: [taker], outbound: [taker], foreign: [], unowned: [], errors: [] }] }] });
  if (process.platform !== 'win32') assert.equal(statSync(join(f.dataDir, 'aws', 'blocklist-state.json')).mode & 0o777, 0o600);
  assert.deepEqual(logs, ['aws blocklist: seq 7, 2 tagged network ACLs in 1 regions, 0 errors']);
  // The next pass finds everything in place and only looks.
  aws.calls.length = 0;
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now + PASS_MS, ec2: aws.ec2 }).tick();
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null]]);
});

test('a rule made by hand at number 10: never deleted or duplicated unless the list itself let that address go', async (t) => {
  const handMade = [`in 10 deny ${taker}/32`, `out 10 deny ${taker}/32`];
  const unowned = [{ number: 10, direction: 'inbound', address: taker }, { number: 10, direction: 'outbound', address: taker }];
  for (const [when, list, changes, left, record] of [
    ['the list is absent', null, [], handMade, null],
    ['the list is there and empty', { blocks: [] }, [], handMade, { unowned, inbound: [] }],
    ['the list holds that address', { blocks: [block(taker)] }, [], handMade, { unowned: [], inbound: [taker] }],
    ['the list holds another address', { blocks: [block(other)] }, [`Create acl-00000001 in 1 deny -1 ${other}/32`, `Create acl-00000001 out 1 deny -1 ${other}/32`], [`in 1 deny ${other}/32`, ...handMade, `out 1 deny ${other}/32`].sort(), { unowned, inbound: [other] }],
    // Only now is it the console's to remove: the list held the address, and let it go.
    ['the list held it and it ran out', { blocks: [block(taker, { expiresAt: new Date(now - 60_000).toISOString() })] }, ['Delete acl-00000001 in 10', 'Delete acl-00000001 out 10'], [], { unowned: [], inbound: [] }],
    ['the list held it and it was unblocked', { blocks: [], lifted: [lift(taker)] }, ['Delete acl-00000001 in 10', 'Delete acl-00000001 out 10'], [], { unowned: [], inbound: [] }],
    ['the list held it, it ran out and was dropped', { blocks: [], lifted: [lift(taker, { by: { expiry: true } })] }, ['Delete acl-00000001 in 10', 'Delete acl-00000001 out 10'], [], { unowned: [], inbound: [] }],
  ]) {
    const f = fixture(t, list ? { blocks: list.blocks, lifted: list.lifted } : {}), aws = account({ 'us-west-2': [acl(1, pair(10))] });
    await pass(f, aws);
    assert.deepEqual([aws.changes(), aws.low('us-west-2', 0)], [changes, left], when);
    if (record) { const [a] = f.state().regions[0].acls; assert.deepEqual([a.unowned, a.inbound, a.errors], [record.unowned, record.inbound, []], when); } else assert.equal(f.state(), null, when);
    // And a second pass changes nothing more.
    aws.calls.length = 0;
    await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now + PASS_MS, ec2: aws.ec2 }).tick();
    assert.deepEqual(aws.changes(), [], `${when}: a second pass`);
  }
});

test('in its rule numbers it removes only what the list let go; what it has no record of is reported and stays', async (t) => {
  const f = fixture(t, { blocks: [block(taker), block(other)], lifted: [lift('192.0.2.1'), lift('192.0.2.2')] });
  const foreign = [rule(1, false, { RuleAction: 'allow', CidrBlock: '192.0.2.0/24' }), rule(2, false, { Protocol: '6', PortRange: { From: 22, To: 22 } }), rule(3, false, { CidrBlock: '203.0.113.0/24' }),
    rule(4, false, { CidrBlock: undefined, Ipv6CidrBlock: '2001:db8::7/128' }), rule(6, true, { CidrBlock: '0.0.0.0/0' })];
  // The list let 192.0.2.1 go: its denies are removed. It never held 198.51.100.99, 10.0.0.9 or our own 198.51.100.1: theirs stay, whoever made them.
  const let_go = [rule(5, false, { CidrBlock: '192.0.2.1/32' }), rule(1, true, { CidrBlock: '192.0.2.1/32' })];
  const unknown = [rule(7, false, { CidrBlock: `${stranger}/32` }), rule(40, true, { CidrBlock: `${stranger}/32` }), rule(8, false, { CidrBlock: '10.0.0.9/32' }), rule(9, false, { CidrBlock: '198.51.100.1/32' })];
  // Outside the rule numbers: the same kind of deny at 41 and 50, for an address the list let go. Not the console's.
  const outside = [rule(41, false, { CidrBlock: '192.0.2.1/32' }), rule(50, true, { CidrBlock: '192.0.2.2/32' })];
  const aws = account({ 'us-west-2': [acl(1, [...foreign, ...let_go, ...unknown, ...outside, rule(9, true)])] });
  await pass(f, aws);
  assert.deepEqual(aws.changes().map((c) => c.replace('acl-00000001 ', '')), [
    'Delete in 5', `Create in 5 deny -1 ${taker}/32`, `Create in 6 deny -1 ${other}/32`,
    'Delete out 1', `Create out 1 deny -1 ${other}/32`], 'inbound then outbound; removals first; the lowest number that is free, a removed one included');
  assert.deepEqual(aws.low('us-west-2', 0), ['in 1 allow 192.0.2.0/24', `in 2 deny ${taker}/32`, 'in 3 deny 203.0.113.0/24', 'in 4 deny undefined', `in 5 deny ${taker}/32`, `in 6 deny ${other}/32`,
    `in 7 deny ${stranger}/32`, 'in 8 deny 10.0.0.9/32', 'in 9 deny 198.51.100.1/32', `out 1 deny ${other}/32`, `out 40 deny ${stranger}/32`, 'out 6 deny 0.0.0.0/0', `out 9 deny ${taker}/32`]);
  const [a] = f.state().regions[0].acls;
  assert.deepEqual([a.inbound, a.outbound, a.errors], [[taker, other], [taker, other], []]);
  assert.deepEqual(a.foreign, [{ number: 1, direction: 'inbound' }, { number: 2, direction: 'inbound' }, { number: 3, direction: 'inbound' }, { number: 4, direction: 'inbound' }, { number: 6, direction: 'outbound' }],
    'what is there and is not a deny of one address is named by number and direction only');
  assert.deepEqual(a.unowned, [{ number: 7, direction: 'inbound', address: stranger }, { number: 8, direction: 'inbound', address: '10.0.0.9' }, { number: 9, direction: 'inbound', address: '198.51.100.1' },
    { number: 40, direction: 'outbound', address: stranger }], 'in place, not on the list: reported with its address, and never removed');
  // Everything outside the rule numbers is as it was: the defaults, and the two denies at 41 and 50.
  const { NetworkAcls: [seen] } = await aws.ec2('us-west-2').send({ constructor: { name: 'DescribeNetworkAclsCommand' }, input: { Filters: [{ Name: 'tag:DashStatusBlocklist', Values: ['managed'] }] } }, { abortSignal: AbortSignal.timeout(1000) });
  assert.deepEqual(seen.Entries.filter((e) => e.RuleNumber > BLOCK_RULES.last).map((e) => `${e.Egress ? 'out' : 'in'} ${e.RuleNumber}`).sort(), ['in 100', 'in 101', 'in 32767', 'in 32768', 'in 41', 'out 100', 'out 101', 'out 32767', 'out 32768', 'out 50']);
});

test('only network ACLs tagged for the block list are looked at; with none tagged nothing is done, and that is said', async (t) => {
  const untagged = (id, entries) => acl(id, entries, [{ Key: 'Name', Value: 'mainnet' }]);
  const nearly = [[{ Key: 'DashStatusBlocklist', Value: 'Managed' }], [{ Key: 'dashstatusblocklist', Value: 'managed' }], [{ Key: 'DashStatusBlocklist', Value: '' }], []];
  // One tagged ACL beside mainnet's and four whose tag is not the tag.
  const f = fixture(t, { blocks: [block(taker)], lifted: [lift(other)] });
  const world = () => ({ 'us-west-2': [acl(1), untagged(2, pair(10, other)), ...nearly.map((tags, k) => acl(3 + k, pair(10, other), tags))] });
  const aws = account(world());
  await pass(f, aws);
  assert.deepEqual([aws.changes(), f.state().regions[0].acls.map((a) => a.id)], [[`Create acl-00000001 in 1 deny -1 ${taker}/32`, `Create acl-00000001 out 1 deny -1 ${taker}/32`], ['acl-00000001']]);
  for (const n of [1, 2, 3, 4, 5]) assert.deepEqual(aws.low('us-west-2', n), [`in 10 deny ${other}/32`, `out 10 deny ${other}/32`], 'an ACL nobody tagged keeps even a deny the list let go');
  // An account that answers with more than was asked for: the tag is checked again on what came back.
  const loose = account(world(), { everything: true }), g = fixture(t, { blocks: [block(taker)], lifted: [lift(other)] });
  await pass(g, loose);
  assert.deepEqual([loose.changes().length, g.state().regions[0].acls.map((a) => a.id)], [2, ['acl-00000001']]);
  // No tagged ACL anywhere, and an address on the list: nothing is done, and the state says why.
  const none = account({ 'us-west-2': [untagged(1), untagged(2, pair(10))] }), h = fixture(t, { blocks: [block(taker)] });
  await pass(h, none);
  assert.deepEqual([none.changes(), h.state().errors, h.state().regions], [[], ['NoTaggedNetworkAcl'], [{ region: 'us-west-2', read: true, errors: [], acls: [] }]]);
  // With nothing on the list there is nothing to put anywhere, and nothing to say.
  const idle = fixture(t, { blocks: [] });
  await pass(idle, none);
  assert.deepEqual(idle.state().errors, []);
  // A region that could not be read is not "no tagged ACL".
  const dark = fixture(t, { blocks: [block(taker)] });
  await pass(dark, account({ 'us-west-2': [untagged(1)] }, { fail: () => 'RequestExpired' }));
  assert.deepEqual([dark.state().errors, dark.state().regions[0].errors], [[], ['RequestExpired']]);
  // Nor is a pass that had no region to look at: nothing runs anywhere, or there is no inventory to say where.
  for (const [inventory, errors] of [[{ instances: [instance('us-west-2', 1, { state: 'stopped' })] }, []], [{ instances: undefined }, ['InventoryIncomplete']]]) {
    const nowhere = fixture(t, { blocks: [block(taker)], inventory }), asked = account({ 'us-west-2': [untagged(1)] });
    await pass(nowhere, asked);
    assert.deepEqual([asked.calls, nowhere.state().errors, nowhere.state().regions], [[], errors, []]);
  }
});

test('a block that has run out, or was taken off the list, is removed from the ACLs', async (t) => {
  const f = fixture(t, { blocks: [block(taker, { expiresAt: new Date(now + 60_000).toISOString() }), block(other, { expiresAt: null })] });
  const aws = account({ 'us-west-2': [acl(1)] });
  let time = now;
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  await reconciler.tick();
  assert.deepEqual(aws.low('us-west-2', 0), [`in 1 deny ${taker}/32`, `in 2 deny ${other}/32`, `out 1 deny ${taker}/32`, `out 2 deny ${other}/32`]);
  // Nobody touched the list: its time ran out, and the next pass lifts it.
  time += PASS_MS;
  await reconciler.tick();
  assert.deepEqual([aws.low('us-west-2', 0), f.state().regions[0].acls[0].inbound], [[`in 2 deny ${other}/32`, `out 2 deny ${other}/32`], [other]]);
  // Unblocked by an administrator: the list changes, and it is lifted on the next call, not ten minutes later.
  f.list([], 2, [lift(other), lift(taker, { by: { expiry: true } })]); time += 60_000;
  await reconciler.tick();
  assert.deepEqual([aws.low('us-west-2', 0), f.state().seq, f.state().regions[0].acls[0].inbound], [[], 2, []]);
  // Blocked again: the same address is put back, and is the list's again.
  f.list([block(other)], 3, []); time += 60_000;
  await reconciler.tick();
  assert.deepEqual([aws.low('us-west-2', 0), f.state().regions[0].acls[0].unowned], [[`in 1 deny ${other}/32`, `out 1 deny ${other}/32`], []]);
});

test('asked every minute, it makes a pass every ten, at once when the list changed, and never two at a time', async (t) => {
  const f = fixture(t, { blocks: [block(taker)] });
  const aws = account({ 'us-west-2': [acl(1)] });
  let time = now, release = null;
  const slow = (region) => ({ send: async (...args) => { if (release) await release; return aws.ec2(region).send(...args); } });
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: slow });
  const passes = () => aws.calls.filter((c) => c[1] === 'DescribeNetworkAcls').length;
  let open; release = new Promise((r) => { open = r; });
  const first = reconciler.tick();
  time += PASS_MS + 1000; f.list([block(taker), block(other)], 2);
  const second = reconciler.tick();
  open(); release = null; await Promise.all([first, second]);
  assert.equal(passes(), 1, 'a call while a pass runs does nothing, although one is due and the list changed');
  await reconciler.tick(); assert.equal(passes(), 2, 'the change is applied by the next call');
  time += PASS_MS - 1000; await reconciler.tick(); assert.equal(passes(), 2);
  time += 1000; await reconciler.tick(); assert.equal(passes(), 3);
  time += 60_000; await reconciler.tick(); assert.equal(passes(), 3);
  f.list([block(taker)], 3, [lift(other)]); await reconciler.tick(); assert.equal(passes(), 4, 'at once when the list changed');
  assert.deepEqual(aws.low('us-west-2', 0), [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`]);
});

test('one entry, one ACL or one region failing does not stop the others, and the state names each error', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], lifted: [lift(other)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2), instance('ap-south-1', 3), instance('sa-east-1', 4, { state: 'stopped' })] } });
  const aws = account({ 'us-west-2': [acl(1, [rule(3, false, { CidrBlock: `${other}/32` })]), acl(2), acl(3)], 'eu-west-1': [acl(4)], 'ap-south-1': [acl(5)], 'sa-east-1': [acl(6)] }, {
    fail: (region, op, input) => (region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'UnauthorizedOperation'
      : input.NetworkAclId === 'acl-00000001' && op === 'DeleteNetworkAclEntry' ? 'UnauthorizedOperation'
        : input.NetworkAclId === 'acl-00000002' && op === 'CreateNetworkAclEntry' && !input.Egress ? 'NetworkAclEntryLimitExceeded' : null) });
  const logs = [];
  await pass(f, aws, { log: (line) => logs.push(line) });
  const state = f.state(), byId = Object.fromEntries(state.regions.flatMap((r) => r.acls).map((a) => [a.id, a]));
  assert.deepEqual(state.regions.map((r) => [r.region, r.read, r.errors, r.acls.length]), [['ap-south-1', true, [], 1], ['eu-west-1', false, ['UnauthorizedOperation'], 0], ['us-west-2', true, [], 3]], 'a region with nothing running is not looked at');
  // The delete was refused: the deny the list let go is still there, and the state says so. The creates beside it went through.
  assert.deepEqual(byId['acl-00000001'], { id: 'acl-00000001', vpcId: 'vpc-00000001', inbound: [taker, other], outbound: [taker], foreign: [], unowned: [], errors: ['UnauthorizedOperation'] });
  assert.deepEqual(byId['acl-00000002'], { id: 'acl-00000002', vpcId: 'vpc-00000002', inbound: [], outbound: [taker], foreign: [], unowned: [], errors: ['NetworkAclEntryLimitExceeded'] });
  for (const id of ['acl-00000003', 'acl-00000005']) assert.deepEqual([byId[id].inbound, byId[id].outbound, byId[id].errors], [[taker], [taker], []], id);
  assert.ok(!JSON.stringify(state).includes('message with details'), 'the name of an error, never its text');
  assert.match(logs[0], /4 tagged network ACLs in 3 regions, 3 errors$/);
  assert.deepEqual(placed(state, taker), { acls: 4, inPlace: 3 }, 'in place means both directions');
});

test('a region that could not be read keeps its record: a deny that was in place there is in place until a pass has seen otherwise', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] } });
  let dark = false, time = now;
  const aws = account({ 'us-west-2': [acl(1)], 'eu-west-1': [acl(2)] }, { fail: (region, op) => (dark && region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'RequestExpired' : null) });
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  await reconciler.tick();
  assert.deepEqual(f.state().regions.map((r) => [r.region, r.read, r.acls[0].inbound]), [['eu-west-1', true, [taker]], ['us-west-2', true, [taker]]]);
  // Reads of eu-west-1 start failing. Then an administrator unblocks.
  dark = true; time += PASS_MS; await reconciler.tick();
  f.list([], 2, [lift(taker)]); time += 60_000; await reconciler.tick();
  let state = f.state();
  assert.deepEqual(state.regions.map((r) => [r.region, r.read, r.errors, r.acls.map((a) => [a.id, a.inbound, a.outbound])]),
    [['eu-west-1', false, ['RequestExpired'], [['acl-00000002', [taker], [taker]]]], ['us-west-2', true, [], [['acl-00000001', [], []]]]], 'lifted where it could be read; on record as in place where it could not');
  assert.deepEqual([state.seq, aws.low('eu-west-1', 0), placed(state, taker)], [2, [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`], { acls: 2, inPlace: 1 }]);
  // And for as long as it cannot be read, though the instance there has stopped in the meantime.
  f.scanned({ instances: [instance('us-west-2', 1)] }, time + PASS_MS);
  time += PASS_MS; await reconciler.tick();
  assert.deepEqual(f.state().regions.map((r) => [r.region, r.read, r.acls[0]?.inbound]), [['eu-west-1', false, [taker]], ['us-west-2', true, []]]);
  // It can be read again: the deny is removed, and with nothing left there the region is not looked at any more.
  dark = false; time += PASS_MS; await reconciler.tick();
  state = f.state();
  assert.deepEqual([state.regions.map((r) => [r.region, r.read, r.acls[0].inbound]), aws.low('eu-west-1', 0)], [[['eu-west-1', true, []], ['us-west-2', true, []]], []]);
  aws.calls.length = 0; time += PASS_MS; await reconciler.tick();
  assert.deepEqual(aws.calls.map((c) => c[0]), ['us-west-2']);
});

test('a lift is applied once: when no deny of the address is left it is finished, and a deny made afterwards is somebody else\'s', async (t) => {
  const world = { 'us-west-2': [acl(1, pair(1)), acl(2, pair(1))] }, DAYS = 86400_000;
  const f = fixture(t, { blocks: [block(taker)] }), aws = account(world);
  let time = now;
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  const next = async (ms) => { time += ms; f.scanned({}, time); aws.calls.length = 0; await reconciler.tick(); return f.state(); };
  assert.deepEqual((await next(0)).lifted, []);
  // Unblocked: the denies are removed, and the lift is on record as finished, by its address and its date.
  const first = lift(taker, { at: new Date(now + 30_000).toISOString() });
  f.list([], 2, [first]);
  let state = await next(60_000);
  assert.deepEqual([aws.changes().length, aws.low('us-west-2', 0), aws.low('us-west-2', 1), state.lifted], [4, [], [], [{ address: taker, at: first.at }]]);
  // Twenty days later somebody denies the same address by hand, at rule 15. The lift is not applied a second time: the rule stays, and is nobody's.
  world['us-west-2'][0].Entries.push(...pair(15));
  for (const later of [20 * DAYS, PASS_MS, 30 * DAYS]) {
    state = await next(later);
    assert.deepEqual([aws.changes(), aws.low('us-west-2', 0), state.regions[0].acls[0].unowned, state.lifted],
      [[], [`in 15 deny ${taker}/32`, `out 15 deny ${taker}/32`], [{ number: 15, direction: 'inbound', address: taker }, { number: 15, direction: 'outbound', address: taker }], [{ address: taker, at: first.at }]]);
  }
  // Blocked again: the rule made by hand is adopted (it is the console's from now on), and the old lift is forgotten with the list's record of it.
  f.list([block(taker, { expiresAt: null })], 3, []);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), state.lifted, state.regions[0].acls.map((a) => [a.inbound, a.unowned])], [[`Create acl-00000002 in 1 deny -1 ${taker}/32`, `Create acl-00000002 out 1 deny -1 ${taker}/32`], [], [[[taker], []], [[taker], []]]]);
  // Unblocked a second time: a new lift, with its own date, and it is applied. The adopted rule goes with it.
  const second = lift(taker, { at: new Date(time + 30_000).toISOString() });
  f.list([], 4, [second]);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), aws.low('us-west-2', 0), state.lifted], [['Delete acl-00000001 in 15', 'Delete acl-00000001 out 15', 'Delete acl-00000002 in 1', 'Delete acl-00000002 out 1'], [], [{ address: taker, at: second.at }]]);
  // Without the agent's state file the record of what is finished is gone, and a lift the list still has is applied once more:
  // a deny of that address made by hand in the meantime is removed with it.
  world['us-west-2'][1].Entries.push(...pair(20));
  assert.deepEqual((await next(PASS_MS)).regions[0].acls[1].unowned.length, 2);
  rmSync(join(f.dataDir, 'aws', 'blocklist-state.json'));
  state = await next(PASS_MS);
  assert.deepEqual([aws.changes(), state.lifted], [['Delete acl-00000002 in 20', 'Delete acl-00000002 out 20'], [{ address: taker, at: second.at }]]);
  // The same address let go under a new date (put into the file by hand, as the runbook has it) is a new lift, and is applied.
  world['us-west-2'][0].Entries.push(...pair(21));
  const third = lift(taker, { at: new Date(time).toISOString() });
  f.list([], 5, [third]);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), state.lifted], [['Delete acl-00000001 in 21', 'Delete acl-00000001 out 21'], [{ address: taker, at: third.at }]]);
});

test('a lift is finished only by a pass that read every region and left no deny of the address anywhere', async (t) => {
  const world = { 'us-west-2': [acl(1, pair(1)), acl(2, pair(1))], 'eu-west-1': [acl(3, pair(1))] };
  const f = fixture(t, { blocks: [block(taker), block(other)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] } });
  let refuse = true, dark = false, time = now;
  const aws = account(world, { fail: (region, op, input) => (dark && region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'RequestExpired' : refuse && op === 'DeleteNetworkAclEntry' && input.NetworkAclId === 'acl-00000002' && input.Egress && input.RuleNumber === 1 ? 'UnauthorizedOperation' : null) });
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  const next = async (ms) => { time += ms; f.scanned({ instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] }, time); aws.calls.length = 0; await reconciler.tick(); return f.state(); };
  await next(0);
  // Two addresses are unblocked. One delete is refused: that lift is not finished, and is tried again; the other address is done with.
  const gone = [lift(taker), lift(other)];
  f.list([], 2, gone);
  let state = await next(60_000);
  assert.deepEqual([state.lifted, aws.low('us-west-2', 1), state.regions[1].acls[1].outbound], [[{ address: other, at }], [`out 1 deny ${taker}/32`], [taker]]);
  state = await next(PASS_MS);
  assert.deepEqual([aws.changes(), state.lifted], [['Delete acl-00000002 out 1'], [{ address: other, at }]], 'tried again, and only that one');
  // The delete goes through, and a region cannot be read: nothing is finished by a pass that did not see everything.
  refuse = false; dark = true;
  state = await next(PASS_MS);
  assert.deepEqual([aws.low('us-west-2', 1), state.lifted, state.regions.map((r) => r.read)], [[], [{ address: other, at }], [false, true]]);
  dark = false;
  state = await next(PASS_MS);
  assert.deepEqual([aws.changes(), state.lifted.map((l) => l.address).sort()], [[], [taker, other].sort()]);
  // A block that ran out is the same lift before and after the list drops it: finished once, it is not applied again when the list is next written.
  const ran = new Date(time - 60_000).toISOString();
  world['us-west-2'][0].Entries.push(...pair(1, stranger));
  f.list([block(stranger, { expiresAt: ran })], 3, gone);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), state.lifted.find((l) => l.address === stranger)], [['Delete acl-00000001 in 1', 'Delete acl-00000001 out 1'], { address: stranger, at: ran }]);
  world['us-west-2'][0].Entries.push(...pair(9, stranger));
  f.list([], 4, [...gone, lift(stranger, { at: ran, by: { expiry: true } })]);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), state.regions[1].acls[0].unowned.map((u) => [u.number, u.address]), state.lifted.length], [[], [[9, stranger], [9, stranger]], 3]);
});

test('an ACL that loses its tag while it holds denies is still read, by its id, reported, and never written to', async (t) => {
  const untag = (a) => { a.Tags = [{ Key: 'Name', Value: 'testnet' }]; }, retag = (a) => { a.Tags = TAGGED; };
  const world = { 'us-west-2': [acl(1), acl(2)] }, [one, two] = world['us-west-2'];
  const f = fixture(t, { blocks: [block(taker)] }), aws = account(world);
  let time = now, lookups = null;
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: (region) => ({ send: async (command, options) => {
    if (lookups && command.input.NetworkAclIds) throw Object.assign(new Error('not now'), { name: lookups });
    return aws.ec2(region).send(command, options);
  } }) });
  const next = async (ms = PASS_MS) => { time += ms; f.scanned({}, time); aws.calls.length = 0; await reconciler.tick(); return f.state(); };
  const record = (state) => state.regions[0].acls.map((a) => [a.id, a.untagged === true, a.inbound, a.outbound, a.errors]);
  let state = await next(0);
  assert.deepEqual([record(state), placed(state, taker)], [[['acl-00000001', false, [taker], [taker], []], ['acl-00000002', false, [taker], [taker], []]], { acls: 2, inPlace: 2 }]);
  // Two tagged ACLs hold the block, and one loses its tag. It no longer comes back with the tagged ones, and is asked for by its id.
  untag(two);
  state = await next();
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null], ['us-west-2', 'DescribeNetworkAcls', 'acl-00000002']], 'looked at, and nothing else');
  assert.deepEqual([record(state), state.errors, placed(state, taker)], [[['acl-00000001', false, [taker], [taker], []], ['acl-00000002', true, [taker], [taker], ['NetworkAclNotTagged']]], [], { acls: 1, inPlace: 1 }]);
  // The address is unblocked: lifted where the console may write. The ACL without the tag keeps its deny, stays on record, and the lift is not finished.
  f.list([], 2, [lift(taker)]);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), aws.low('us-west-2', 1), record(state), state.lifted], [['Delete acl-00000001 in 1', 'Delete acl-00000001 out 1'], [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`],
    [['acl-00000001', false, [], [], []], ['acl-00000002', true, [taker], [taker], ['NetworkAclNotTagged']]], []]);
  // A look that fails says nothing: the record stays as it was. So does every later pass, for as long as the deny is there.
  lookups = 'RequestLimitExceeded';
  assert.deepEqual(record(await next())[1], ['acl-00000002', true, [taker], [taker], ['RequestLimitExceeded']]);
  lookups = null;
  for (let k = 0; k < 3; k++) assert.deepEqual([record(await next())[1], aws.changes()], [['acl-00000002', true, [taker], [taker], ['NetworkAclNotTagged']], []]);
  // The tag is put back: it is one of the list's ACLs again, the lift is applied there, and is finished.
  retag(two);
  state = await next();
  assert.deepEqual([aws.changes(), record(state), state.lifted], [['Delete acl-00000002 in 1', 'Delete acl-00000002 out 1'], [['acl-00000001', false, [], [], []], ['acl-00000002', false, [], [], []]], [{ address: taker, at }]]);

  // The last tag is removed, and then the address is unblocked.
  f.list([block(other)], 3, [lift(taker)]);
  state = await next(60_000);
  untag(one); untag(two);
  state = await next();
  assert.deepEqual([record(state), state.errors, aws.calls.map((c) => c[2])], [[['acl-00000001', true, [other], [other], ['NetworkAclNotTagged']], ['acl-00000002', true, [other], [other], ['NetworkAclNotTagged']]], ['NoTaggedNetworkAcl'], [null, 'acl-00000001', 'acl-00000002']]);
  f.list([], 4, [lift(taker), lift(other, { at: new Date(time).toISOString() })]);
  state = await next(60_000);
  assert.deepEqual([aws.changes(), record(state).map((r) => [r[1], r[2]]), state.errors, state.lifted.map((l) => l.address)], [[], [[true, [other]], [true, [other]]], [], [taker]], 'nothing is written, nothing is forgotten, and the lift waits');
  // What else is in such an ACL is told as it is: a deny of an address the list has no record of is nobody's there either.
  one.Entries.push(...pair(7, stranger));
  assert.deepEqual((await next()).regions[0].acls[0].unowned.map((u) => [u.number, u.address]), [[7, stranger], [7, stranger]]);
  // Somebody deletes the list's denies from one by hand, and deletes the other ACL: both leave the record, and the lift is finished.
  one.Entries = one.Entries.filter((e) => !(e.RuleNumber === 1 && e.CidrBlock === `${other}/32`));
  world['us-west-2'].splice(1, 1);
  state = await next();
  assert.deepEqual([aws.changes(), state.regions, state.lifted.map((l) => l.address).sort()], [[], [{ region: 'us-west-2', read: true, errors: [], acls: [] }], [taker, other].sort()]);
  // With nothing on record the region is looked at as any other, and no ACL is asked for by id.
  await next();
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null]]);
});

test('a region nobody has read yet is asked again until it is read, and a pass that breaks off keeps the record of what it did not reach', async (t) => {
  // The very first pass cannot read eu-west-1, so there is no record of it at all. Then the instance there stops.
  const f = fixture(t, { blocks: [block(taker)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] } });
  let dark = true, broken = false, time = now;
  const aws = account({ 'us-west-2': [acl(1)], 'eu-west-1': [acl(2, pair(1, other))] }, { fail: (region, op) => (dark && region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'RequestExpired' : null) });
  const ec2 = (region) => { if (broken && region === 'us-west-2') throw new TypeError('a fault of the console itself'); return aws.ec2(region); };
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2 });
  await reconciler.tick();
  assert.deepEqual(f.state().regions.map((r) => [r.region, r.read, r.acls.length]), [['eu-west-1', false, 0], ['us-west-2', true, 1]]);
  f.scanned({ instances: [instance('us-west-2', 1)] });
  aws.calls.length = 0; time += PASS_MS; await reconciler.tick();
  assert.deepEqual([aws.calls.map((c) => c[0]), f.state().regions.map((r) => [r.region, r.read])], [['eu-west-1', 'us-west-2'], [['eu-west-1', false], ['us-west-2', true]]], 'not read is not "nothing there"');
  // It answers: what is there is put on record (a deny nobody here made), and the block is put in place there too.
  dark = false; f.scanned({ instances: [instance('us-west-2', 1)] }, time + PASS_MS); time += PASS_MS; await reconciler.tick();
  assert.deepEqual(f.state().regions[0], { region: 'eu-west-1', read: true, errors: [], acls: [{ id: 'acl-00000002', vpcId: 'vpc-00000002', inbound: [taker], outbound: [taker], foreign: [],
    unowned: [{ number: 1, direction: 'inbound', address: other }, { number: 1, direction: 'outbound', address: other }], errors: [] }] });
  // A pass that breaks off before us-west-2: the call fails, the regions it reached are as it found them, and us-west-2 keeps its record as not read.
  broken = true; f.scanned({ instances: [instance('us-west-2', 1)] }, time + PASS_MS); time += PASS_MS;
  await assert.rejects(reconciler.tick(), TypeError);
  const state = f.state();
  assert.deepEqual([state.errors, state.regions.map((r) => [r.region, r.read, r.errors, r.acls.map((a) => a.inbound)])], [['TypeError'], [['eu-west-1', true, [], [[taker]]], ['us-west-2', false, [], [[taker]]]]]);
  assert.ok(!JSON.stringify(state).includes('fault of the console'));
  // And the next pass runs: the one that broke off does not hold the place.
  broken = false; f.scanned({ instances: [instance('us-west-2', 1)] }, time + PASS_MS); time += PASS_MS; await reconciler.tick();
  assert.deepEqual([f.state().errors, f.state().regions.map((r) => r.read)], [[], [true, true]]);
});

test('a region that can never be read again leaves the record by an operator\'s hand, and by nothing else', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] } });
  let dark = false, time = now;
  const aws = account({ 'us-west-2': [acl(1)], 'eu-west-1': [acl(2)] }, { fail: (region, op) => (dark && region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'OptInRequired' : null) });
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  const next = async () => { time += PASS_MS; f.scanned({}, time); aws.calls.length = 0; await reconciler.tick(); return f.state(); };
  const asked = () => aws.calls.filter((c) => c[1] === 'DescribeNetworkAcls').map((c) => c[0]);
  await reconciler.tick();
  // The region is disabled for the account, with a deny in place there. Nothing runs in it any more, the block runs its course and is unblocked:
  // it is asked every time, its record stays, and no lift is finished.
  dark = true;
  f.list([], 2, [lift(taker)]);
  for (let k = 0; k < 4; k++) {
    const state = await next();
    assert.deepEqual([asked(), state.regions.map((r) => [r.region, r.read, r.acls.map((a) => a.inbound)]), state.lifted], [['eu-west-1', 'us-west-2'], [['eu-west-1', false, [[taker]]], ['us-west-2', true, [[]]]], []]);
  }
  // An operator has made sure by hand that nothing is left there, and takes the region out of the agent's state.
  const state = f.state();
  writeAtomic(join(f.dataDir, 'aws', 'blocklist-state.json'), JSON.stringify({ ...state, regions: state.regions.filter((r) => r.region !== 'eu-west-1') }));
  const after = await next();
  assert.deepEqual([asked(), after.regions.map((r) => [r.region, r.read]), after.lifted], [['us-west-2'], [['us-west-2', true]], [{ address: taker, at }]], 'not asked again, and what was waiting on it is done');
});

test('lifting does not need the inventory or the never-block list; putting a deny in place needs both', async (t) => {
  const elsewhere = { errors: [{ region: 'ap-south-1', scope: 'ec2:DescribeAddresses', error: 'RequestLimitExceeded' }] };
  for (const [why, inventory, neverBlock, error] of [['one listing failed in a region far away', elsewhere, [], 'InventoryIncomplete'], ['the inventory is forty minutes old', { at: new Date(now - 40 * 60_000).toISOString() }, [], 'InventoryIncomplete'],
    ['the inventory has no date', { at: undefined }, [], 'InventoryIncomplete'], ['the never-block list cannot be read', {}, 'unreadable', 'NeverBlockUnreadable'], ['a never-block entry is no address', {}, ['not an address'], 'NeverBlockUnreadable']]) {
    // `other` was unblocked and is still denied; `taker` is on the list and in place on one ACL of two; the expired one is to go as well.
    const f = fixture(t, { blocks: [block(taker), block('203.0.113.9', { expiresAt: new Date(now - 1000).toISOString() })], lifted: [lift(other)], inventory });
    const aws = account({ 'us-west-2': [acl(1, [...pair(1), ...pair(2, other), ...pair(3, '203.0.113.9'), ...pair(4, stranger)]), acl(2, pair(1, other))] });
    await pass(f, aws, { neverBlock: () => neverBlock });
    assert.deepEqual(aws.changes(), ['Delete acl-00000001 in 2', 'Delete acl-00000001 in 3', 'Delete acl-00000001 out 2', 'Delete acl-00000001 out 3', 'Delete acl-00000002 in 1', 'Delete acl-00000002 out 1'], `${why}: the unblocked and the expired are lifted, and nothing is created`);
    assert.deepEqual([aws.low('us-west-2', 0), aws.low('us-west-2', 1)], [[`in 1 deny ${taker}/32`, `in 4 deny ${stranger}/32`, `out 1 deny ${taker}/32`, `out 4 deny ${stranger}/32`], []], `${why}: what is on the list stays where it is, and is not put anywhere new`);
    const state = f.state();
    assert.deepEqual([state.errors, state.refused, state.regions[0].acls.map((a) => a.inbound), state.regions[0].acls[0].unowned.length], [[error], [], [[taker], []], 2], why);
  }
  // With nothing on the list there is nothing that cannot be put in place, and so nothing to report.
  const f = fixture(t, { blocks: [], lifted: [lift(other)], inventory: elsewhere }), aws = account({ 'us-west-2': [acl(1, pair(1, other))] });
  await pass(f, aws);
  assert.deepEqual([aws.changes().length, f.state().errors, aws.low('us-west-2', 0)], [2, [], []]);
  // No inventory at all: the regions are those the last pass left a record of, and the lift goes through.
  const g = fixture(t, { blocks: [block(taker)] }), there = account({ 'us-west-2': [acl(1)] });
  let time = now;
  const reconciler = createAwsBlocklist({ dataDir: g.dataDir, clock: () => time, ec2: there.ec2 });
  await reconciler.tick();
  rmSync(join(g.dataDir, 'aws', 'inventory.json'));
  g.list([], 2, [lift(taker)]); time += 60_000; await reconciler.tick();
  assert.deepEqual([there.low('us-west-2', 0), g.state().errors, g.state().regions.map((r) => [r.region, r.read])], [[], [], [['us-west-2', true]]]);
});

test('the guard rails are asked again when the list is applied: an address that is ours or protected now is lifted', async (t) => {
  const f = fixture(t, { blocks: [block(taker), block('198.51.100.1'), block(other)] });
  const aws = account({ 'us-west-2': [acl(1, [...pair(1, '198.51.100.1'), rule(2, false, { CidrBlock: `${other}/32` })])] });
  // 198.51.100.1 has become an address of ours since it was blocked, and 203.0.113.8 was put on the never-block list.
  await pass(f, aws, { neverBlock: () => ['203.0.113.8/29'] });
  assert.deepEqual(aws.low('us-west-2', 0), [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`], 'both are lifted, and the address still wanted takes the free number');
  assert.deepEqual([f.state().refused, f.state().errors], [['198.51.100.1', other], ['AddressRefused']]);
});

test('the cap holds when the list is applied: the oldest twelve, and the rest is said', async (t) => {
  const many = Array.from({ length: MAX_BLOCKS + 2 }, (_, k) => block(`203.0.113.${k + 10}`, { addedAt: new Date(now - (20 - k) * 60_000).toISOString() }));
  const newest = many.slice(-2).map((b) => b.address);
  // Written newest first, as a file edited by hand might be; one of the two newest is denied already.
  const f = fixture(t, { blocks: [...many].reverse() }), aws = account({ 'us-west-2': [acl(1, pair(30, newest[0]))] });
  await pass(f, aws);
  const [a] = f.state().regions[0].acls;
  assert.deepEqual([a.inbound.length, a.outbound.length, a.inbound.includes(newest[1]), f.state().errors], [MAX_BLOCKS, MAX_BLOCKS, false, ['TooManyBlocks']]);
  assert.deepEqual([aws.changes().length, aws.changes().some((c) => newest.some((n) => c.includes(n))), a.unowned], [2 * MAX_BLOCKS, false, []], 'the two beyond the cap are not put in place; the one that is there is left, and is no stranger');
  assert.ok(aws.low('us-west-2', 0).includes(`in 30 deny ${newest[0]}/32`));
});

test('"in place" means in effect: a deny behind a lower rule that allows the address does nothing, and is not counted', async (t) => {
  const allow = (number, egress, cidr, more = {}) => rule(number, egress, { RuleAction: 'allow', CidrBlock: cidr, ...more });
  const f = fixture(t, { blocks: [block(taker)] });
  const aws = account({ 'us-west-2': [
    acl(1, [allow(1, false, '0.0.0.0/0'), ...pair(10)]), // an allow of everything before a rule made by hand: inbound does nothing
    acl(2, [allow(1, false, '203.0.113.0/24', { Protocol: '6', PortRange: { From: 443, To: 443 } }), allow(1, true, '203.0.112.0/24')]), // a new deny lands behind an allow of the address, inbound; outbound the allow is of another range
    acl(3, [allow(20, false, '0.0.0.0/0'), allow(20, true, '0.0.0.0/0')]), // an allow after the deny shadows nothing
    acl(4, [allow(1, false, `${taker}/32`), allow(1, true, '203.0.113.6/31'), rule(2, true, { RuleAction: 'allow', CidrBlock: undefined, Ipv6CidrBlock: '::/0' })]), // the address itself, and the pair of addresses it is one of
    acl(5, [allow(2, false, '0.0.0.0/0'), rule(1, false, { RuleAction: 'allow', CidrBlock: undefined, Ipv6CidrBlock: '::/0' }), rule(1, true, { RuleAction: 'allow', CidrBlock: undefined, Ipv6CidrBlock: '::/0' })]), // inbound the deny takes number 3, behind the allow; outbound an allow of every IPv6 address shadows nothing
  ] });
  await pass(f, aws);
  const acls = f.state().regions[0].acls;
  assert.deepEqual(acls.map((a) => [a.id, a.inbound, a.outbound, a.errors]), [['acl-00000001', [], [taker], ['ShadowedByLowerRule']], ['acl-00000002', [], [taker], ['ShadowedByLowerRule']],
    ['acl-00000003', [taker], [taker], []], ['acl-00000004', [], [], ['ShadowedByLowerRule']], ['acl-00000005', [], [taker], ['ShadowedByLowerRule']]]);
  assert.deepEqual(placed(f.state(), taker), { acls: 5, inPlace: 1 }, 'both directions in effect, or it is not in place');
  // The deny is still made (it takes effect the moment the allow goes), and the hand-made one is neither replaced nor doubled.
  assert.deepEqual([aws.low('us-west-2', 0).filter((e) => e.includes('deny')), aws.low('us-west-2', 1).filter((e) => e.includes('deny'))], [[`in 10 deny ${taker}/32`, `out 10 deny ${taker}/32`], [`in 2 deny ${taker}/32`, `out 2 deny ${taker}/32`]]);
});

test('the IAM policy lets the agent change an entry only on a network ACL that carries the tag, and nothing else of EC2', () => {
  const policy = JSON.parse(readFileSync(new URL('../deploy/iam/status-blocklist.json', import.meta.url), 'utf8'));
  const allowed = policy.Statement.map((s) => [s.Effect, [s.Action].flat().sort(), s.Resource, s.Condition ?? null]);
  assert.deepEqual(allowed, [['Allow', ['ec2:DescribeNetworkAcls'], '*', null],
    ['Allow', ['ec2:CreateNetworkAclEntry', 'ec2:DeleteNetworkAclEntry'], 'arn:aws:ec2:*:*:network-acl/*', { StringEquals: { [`aws:ResourceTag/${ACL_TAG.key}`]: ACL_TAG.value } }]]);
  // The calls the reconciler makes are these three and no other: what the policy allows and what the code asks for are one list.
  const source = readFileSync(new URL('./aws-blocklist.js', import.meta.url), 'utf8');
  assert.deepEqual([...new Set(source.match(/\b[A-Z][A-Za-z]+Command\b/g))].map((c) => `ec2:${c.replace(/Command$/, '')}`).sort(), policy.Statement.flatMap((s) => s.Action).sort());
  // And the agent hands this reconciler and the data transfer report the never-block list as neverBlockOf gives it (a list that cannot be read is
  // not an empty one), never the field of the settings as it stands.
  const index = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.deepEqual([index.match(/neverBlock: \(\) => neverBlockOf\(settingsRead\)/g)?.length, /settings\.aws\.neverBlock/.test(index)], [2, false]);
});

test('what is of its kind is a deny of every protocol for one IPv4 address, and the plan never leaves the rule numbers', () => {
  for (const [entry, address] of [[rule(10, false), taker], [rule(10, false, { CidrBlock: '203.0.113.7/24' }), null], [rule(10, false, { CidrBlock: '203.0.113.7' }), null], [rule(10, false, { RuleAction: 'allow' }), null],
    [rule(10, false, { Protocol: '6' }), null], [rule(10, false, { Protocol: -1 }), null], [rule(10, false, { Ipv6CidrBlock: '::/0' }), null], [rule(10, false, { CidrBlock: '0203.0.113.7/32' }), null],
    [rule(10, false, { CidrBlock: undefined }), null], [null, null], [{}, null]]) assert.equal(deniedAddress(entry), address, JSON.stringify(entry));
  assert.deepEqual([BLOCK_RULES.first, BLOCK_RULES.last, ACL_TAG], [1, 40, { key: 'DashStatusBlocklist', value: 'managed' }]);
  // Rule numbers that are full of other people's rules: nothing is created, nothing is displaced, and the plan says there was no room.
  const full = Array.from({ length: 40 }, (_, k) => rule(k + 1, false, { RuleAction: 'allow', CidrBlock: '192.0.2.0/24' }));
  const plan = planAcl([...full, rule(40, true, { CidrBlock: `${other}/32` })], { wanted: [taker, other] });
  assert.deepEqual([plan.create, plan.remove, plan.full, plan.inbound, plan.outbound, plan.foreign.length, plan.unowned],
    [[{ number: 1, egress: true, address: taker }], [], [{ egress: false, address: taker }, { egress: false, address: other }], [], [other], 40, []]);
  // Twelve addresses into empty rule numbers: 1 to 12 in each direction, and a second look plans nothing.
  const twelve = Array.from({ length: 12 }, (_, k) => `203.0.113.${k + 1}`), fresh = planAcl(defaults(), { wanted: twelve });
  assert.deepEqual([fresh.create.length, fresh.create.every((c) => c.number >= 1 && c.number <= 12), fresh.remove, fresh.foreign, fresh.shadowed], [24, true, [], [], []]);
  const after = planAcl([...defaults(), ...fresh.create.map((c) => rule(c.number, c.egress, { CidrBlock: `${c.address}/32` }))], { wanted: twelve });
  assert.deepEqual([after.create, after.remove, after.inbound.length, after.outbound.length], [[], [], 12, 12]);
  // The same address twice is the same address: both are left, none is added.
  const twice = planAcl([rule(10, false), rule(11, false), rule(10, true)], { wanted: [taker] });
  assert.deepEqual([twice.create, twice.remove, twice.inbound, twice.outbound], [[], [], [taker], [taker]]);
  // Told to create nothing, it creates nothing; told nothing of an address, it removes nothing of it.
  const lifting = planAcl([...pair(1, other), ...pair(2, stranger)], { wanted: [taker], lift: [other], create: false });
  assert.deepEqual([lifting.create, lifting.remove.map((r) => [r.number, r.address]), lifting.unowned.map((u) => u.address)], [[], [[1, other], [1, other]], [stranger, stranger]]);
  assert.deepEqual(planAcl(pair(2, stranger), { wanted: [taker], listed: [stranger] }).unowned, [], 'an address that is on the list, though not applied, is no stranger');
  for (const entries of [undefined, null, 'x', [null, 'x', {}]]) assert.deepEqual(planAcl(entries).create, []);
});
