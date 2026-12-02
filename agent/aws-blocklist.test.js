import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwsBlocklist, deniedAddress, planAcl, PASS_MS } from './aws-blocklist.js';
import { BLOCK_RULES } from '../shared/blocklist.js';
import { readJSON, writeAtomic } from '../shared/settings.js';

const now = Date.parse('2026-12-02T12:00:00Z'), at = new Date(now).toISOString(), DAY = 86400_000;
const taker = '203.0.113.7', other = '203.0.113.8';
const rule = (number, egress, more = {}) => ({ RuleNumber: number, Egress: egress, Protocol: '-1', RuleAction: 'deny', CidrBlock: `${taker}/32`, ...more });
// What every network ACL has: allow everything at 100, and the deny nobody can remove, for IPv4 and IPv6.
const defaults = () => [false, true].flatMap((egress) => [rule(100, egress, { RuleAction: 'allow', CidrBlock: '0.0.0.0/0' }), rule(101, egress, { RuleAction: 'allow', CidrBlock: undefined, Ipv6CidrBlock: '::/0' }),
  rule(32767, egress, { CidrBlock: '0.0.0.0/0' }), rule(32768, egress, { CidrBlock: undefined, Ipv6CidrBlock: '::/0' })]);
const acl = (id, entries = []) => ({ NetworkAclId: `acl-0000000${id}`, VpcId: `vpc-0000000${id}`, Entries: [...defaults(), ...entries] });
const block = (address, more = {}) => ({ address, addedAt: at, by: { id: 9920871, login: 'ktechmidas' }, reason: 'takes blocks from eleven nodes', incident: null, expiresAt: new Date(now + 30 * DAY).toISOString(), ...more });
const instance = (region, n = 1, more = {}) => ({ region, id: `i-000000000000000${n}`, state: 'running', publicIp: `198.51.100.${n}`, privateIp: `10.0.0.${n}`, ...more });

// EC2 as far as network ACLs go: it keeps the entries, and `calls` is every request in order.
function account(acls, { fail = () => null, pageSize = 100 } = {}) {
  const calls = [];
  const ec2 = (region) => ({ send: async (command, options) => {
    const op = command.constructor.name.replace(/Command$/, ''), input = command.input;
    calls.push([region, op, op === 'DescribeNetworkAcls' ? (input.NextToken ?? null) : `${input.NetworkAclId} ${input.Egress ? 'out' : 'in'} ${input.RuleNumber}${input.CidrBlock ? ` ${input.RuleAction} ${input.Protocol} ${input.CidrBlock}` : ''}`]);
    assert.ok(options.abortSignal instanceof AbortSignal);
    const failure = fail(region, op, input);
    if (failure) throw Object.assign(new Error('a message with details that must not be kept'), { name: failure });
    const mine = acls[region] || [];
    if (op === 'DescribeNetworkAcls') {
      const from = Number(input.NextToken || 0);
      return { NetworkAcls: structuredClone(mine.slice(from, from + pageSize)), NextToken: from + pageSize < mine.length ? String(from + pageSize) : undefined };
    }
    const target = mine.find((a) => a.NetworkAclId === input.NetworkAclId), at_ = target.Entries.findIndex((e) => e.RuleNumber === input.RuleNumber && e.Egress === input.Egress);
    if (op === 'CreateNetworkAclEntry') {
      if (at_ >= 0) throw Object.assign(new Error('exists'), { name: 'NetworkAclEntryAlreadyExists' });
      target.Entries.push({ RuleNumber: input.RuleNumber, Egress: input.Egress, Protocol: input.Protocol, RuleAction: input.RuleAction, CidrBlock: input.CidrBlock });
    } else if (op === 'DeleteNetworkAclEntry') {
      if (at_ < 0) throw Object.assign(new Error('missing'), { name: 'InvalidNetworkAclEntry.NotFound' });
      target.Entries.splice(at_, 1);
    } else throw new Error(`a call the block list has no business making: ${op}`);
    return {};
  } });
  return { ec2, calls, managed: (region, n) => acls[region][n].Entries.filter((e) => e.RuleNumber <= BLOCK_RULES.last).map((e) => `${e.Egress ? 'out' : 'in'} ${e.RuleNumber} ${e.RuleAction} ${e.CidrBlock}`).sort() };
}
function fixture(t, { blocks, seq = 1, inventory = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aws-blocklist-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeAtomic(join(dataDir, 'aws', 'inventory.json'), JSON.stringify({ at, errors: [], instances: [instance('us-west-2')], addresses: [], natGateways: [], ...inventory }));
  const list = (next, n) => writeAtomic(join(dataDir, 'aws', 'blocklist.json'), JSON.stringify({ schemaVersion: 1, seq: n, updatedAt: at, blocks: next }));
  if (blocks) list(blocks, seq);
  return { dataDir, list, state: () => readJSON(join(dataDir, 'aws', 'blocklist-state.json')) };
}

test('without a list the console asks nothing of AWS and changes nothing', async (t) => {
  const f = fixture(t), aws = account({ 'us-west-2': [acl(1, [rule(10, false), rule(10, true)])] });
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2 });
  await reconciler.tick();
  assert.deepEqual([aws.calls, existsSync(join(f.dataDir, 'aws', 'blocklist-state.json'))], [[], false], 'not one call, and no state written');
  // A file that is not a list is no list: it blocks nothing and, above all, unblocks nothing.
  for (const damaged of ['', '{', '[]', '{"schemaVersion":2,"seq":1,"blocks":[]}', '{"schemaVersion":1,"seq":"1","blocks":[]}', '{"schemaVersion":1,"seq":1}']) {
    writeAtomic(join(f.dataDir, 'aws', 'blocklist.json'), damaged);
    await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2 }).tick();
  }
  assert.deepEqual([aws.calls, aws.managed('us-west-2', 0)], [[], [`in 10 deny ${taker}/32`, `out 10 deny ${taker}/32`]]);
});

test('one address: a rule somebody made by hand is adopted as it is, and an ACL without it gets both directions', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], seq: 7 });
  const aws = account({ 'us-west-2': [acl(1, [rule(10, false), rule(10, true)]), acl(2)] });
  const logs = [];
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2, log: (line) => logs.push(line) }).tick();
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null],
    ['us-west-2', 'CreateNetworkAclEntry', `acl-00000002 in 1 deny -1 ${taker}/32`], ['us-west-2', 'CreateNetworkAclEntry', `acl-00000002 out 1 deny -1 ${taker}/32`]],
  'nothing is done to the ACL that has it at rule 10; the other gets the lowest free number, inbound then outbound');
  assert.deepEqual(f.state(), { at, seq: 7, errors: [], refused: [], regions: [{ region: 'us-west-2', errors: [], acls: [
    { id: 'acl-00000001', vpcId: 'vpc-00000001', inbound: [taker], outbound: [taker], foreign: [], errors: [] },
    { id: 'acl-00000002', vpcId: 'vpc-00000002', inbound: [taker], outbound: [taker], foreign: [], errors: [] }] }] });
  if (process.platform !== 'win32') assert.equal(statSync(join(f.dataDir, 'aws', 'blocklist-state.json')).mode & 0o777, 0o600);
  assert.deepEqual(logs, ['aws blocklist: seq 7, 2 network ACLs in 1 regions, 0 errors']);
  // The next pass finds everything in place and only looks.
  aws.calls.length = 0;
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now + PASS_MS, ec2: aws.ec2 }).tick();
  assert.deepEqual(aws.calls, [['us-west-2', 'DescribeNetworkAcls', null]]);
});

test('in its range it removes its own kind of deny that is no longer wanted, and nothing else anywhere', async (t) => {
  const f = fixture(t, { blocks: [block(taker), block(other)] });
  const foreign = [rule(1, false, { RuleAction: 'allow' }), rule(2, false, { Protocol: '6', PortRange: { From: 22, To: 22 } }), rule(3, false, { CidrBlock: '203.0.113.0/24' }),
    rule(4, false, { CidrBlock: undefined, Ipv6CidrBlock: '2001:db8::7/128' }), rule(6, true, { CidrBlock: '0.0.0.0/0' })];
  const stale = [rule(5, false, { CidrBlock: '198.51.100.99/32' }), rule(1, true, { CidrBlock: '198.51.100.99/32' }), rule(40, true, { CidrBlock: '192.0.2.1/32' })];
  // Outside the range: the same kind of deny at 41 and 50, for an address that is not wanted. Not the console's.
  const outside = [rule(41, false, { CidrBlock: '198.51.100.99/32' }), rule(50, true, { CidrBlock: '198.51.100.99/32' })];
  const aws = account({ 'us-west-2': [acl(1, [...foreign, ...stale, ...outside, rule(9, true)])] });
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2 }).tick();
  assert.deepEqual(aws.calls.slice(1).map((c) => `${c[1].replace('NetworkAclEntry', '')} ${c[2].replace('acl-00000001 ', '')}`), [
    'Delete in 5', `Create in 5 deny -1 ${taker}/32`, `Create in 6 deny -1 ${other}/32`,
    'Delete out 1', 'Delete out 40', `Create out 1 deny -1 ${other}/32`], 'inbound then outbound; removals first; the lowest number that is free, a removed one included');
  assert.deepEqual(aws.managed('us-west-2', 0), [`in 1 allow ${taker}/32`, `in 2 deny ${taker}/32`, 'in 3 deny 203.0.113.0/24', 'in 4 deny undefined', `in 5 deny ${taker}/32`, `in 6 deny ${other}/32`,
    `out 1 deny ${other}/32`, 'out 6 deny 0.0.0.0/0', `out 9 deny ${taker}/32`]);
  const [a] = f.state().regions[0].acls;
  assert.deepEqual([a.inbound, a.outbound, a.errors], [[taker, other], [taker, other], []]);
  assert.deepEqual(a.foreign, [{ number: 1, direction: 'inbound' }, { number: 2, direction: 'inbound' }, { number: 3, direction: 'inbound' }, { number: 4, direction: 'inbound' }, { number: 6, direction: 'outbound' }],
    'what is in the range and not ours is left alone and named by number and direction only');
  const kept = aws.calls.length;
  assert.equal(JSON.stringify(f.state()).includes('198.51.100.99'), false);
  // Everything outside the range is as it was: the defaults, and the two denies at 41 and 50.
  const rest = aws.ec2('us-west-2'); const { NetworkAcls: [seen] } = await rest.send({ constructor: { name: 'DescribeNetworkAclsCommand' }, input: {} }, { abortSignal: AbortSignal.timeout(1000) });
  assert.deepEqual(seen.Entries.filter((e) => e.RuleNumber > BLOCK_RULES.last).map((e) => `${e.Egress ? 'out' : 'in'} ${e.RuleNumber}`).sort(), ['in 100', 'in 101', 'in 32767', 'in 32768', 'in 41', 'out 100', 'out 101', 'out 32767', 'out 32768', 'out 50']);
  assert.equal(aws.calls.length, kept + 1);
});

test('a block that has run out, or was taken off the list, is removed from the ACLs', async (t) => {
  const f = fixture(t, { blocks: [block(taker, { expiresAt: new Date(now + 60_000).toISOString() }), block(other, { expiresAt: null })] });
  const aws = account({ 'us-west-2': [acl(1)] });
  let time = now;
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  await reconciler.tick();
  assert.deepEqual(aws.managed('us-west-2', 0), [`in 1 deny ${taker}/32`, `in 2 deny ${other}/32`, `out 1 deny ${taker}/32`, `out 2 deny ${other}/32`]);
  // Nobody touched the list: its time ran out, and the next pass lifts it.
  time += PASS_MS;
  await reconciler.tick();
  assert.deepEqual([aws.managed('us-west-2', 0), f.state().regions[0].acls[0].inbound], [[`in 2 deny ${other}/32`, `out 2 deny ${other}/32`], [other]]);
  // Unblocked by an administrator: the list changes, and it is lifted on the next call, not ten minutes later.
  f.list([], 2); time += 60_000;
  await reconciler.tick();
  assert.deepEqual([aws.managed('us-west-2', 0), f.state().seq, f.state().regions[0].acls[0].inbound], [[], 2, []]);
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
  f.list([block(taker)], 3); await reconciler.tick(); assert.equal(passes(), 4, 'at once when the list changed');
  assert.deepEqual(aws.managed('us-west-2', 0), [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`]);
});

test('one entry, one ACL or one region failing does not stop the others, and the state names each error', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2), instance('ap-south-1', 3), instance('sa-east-1', 4, { state: 'stopped' })] } });
  const aws = account({ 'us-west-2': [acl(1, [rule(3, false, { CidrBlock: `${other}/32` })]), acl(2), acl(3)], 'eu-west-1': [acl(4)], 'ap-south-1': [acl(5)], 'sa-east-1': [acl(6)] }, {
    fail: (region, op, input) => (region === 'eu-west-1' && op === 'DescribeNetworkAcls' ? 'UnauthorizedOperation'
      : input.NetworkAclId === 'acl-00000001' && op === 'DeleteNetworkAclEntry' ? 'UnauthorizedOperation'
        : input.NetworkAclId === 'acl-00000002' && op === 'CreateNetworkAclEntry' && !input.Egress ? 'NetworkAclEntryLimitExceeded' : null) });
  const logs = [];
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => now, ec2: aws.ec2, log: (line) => logs.push(line) }).tick();
  const state = f.state(), byId = Object.fromEntries(state.regions.flatMap((r) => r.acls).map((a) => [a.id, a]));
  assert.deepEqual(state.regions.map((r) => [r.region, r.errors, r.acls.length]), [['ap-south-1', [], 1], ['eu-west-1', ['UnauthorizedOperation'], 0], ['us-west-2', [], 3]], 'a region with nothing running is not looked at');
  // The delete was refused: the unwanted deny is still there, and the state says so. The creates beside it went through.
  assert.deepEqual(byId['acl-00000001'], { id: 'acl-00000001', vpcId: 'vpc-00000001', inbound: [taker, other], outbound: [taker], foreign: [], errors: ['UnauthorizedOperation'] });
  assert.deepEqual(byId['acl-00000002'], { id: 'acl-00000002', vpcId: 'vpc-00000002', inbound: [], outbound: [taker], foreign: [], errors: ['NetworkAclEntryLimitExceeded'] });
  for (const id of ['acl-00000003', 'acl-00000005']) assert.deepEqual([byId[id].inbound, byId[id].outbound, byId[id].errors], [[taker], [taker], []], id);
  assert.ok(!JSON.stringify(state).includes('message with details'), 'the name of an error, never its text');
  assert.match(logs[0], /4 network ACLs in 3 regions, 3 errors$/);
});

test('the guard rails are asked again when the list is applied; without a whole inventory nothing is changed at all', async (t) => {
  const f = fixture(t, { blocks: [block(taker), block('198.51.100.1'), block(other)] });
  const aws = account({ 'us-west-2': [acl(1, [rule(1, false, { CidrBlock: '198.51.100.1/32' }), rule(1, true, { CidrBlock: '198.51.100.1/32' }), rule(2, false, { CidrBlock: `${other}/32` })])] });
  let time = now;
  // 198.51.100.1 has become an address of ours since it was blocked, and 203.0.113.8 was put on the never-block list.
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2, neverBlock: () => ['203.0.113.8/29'] });
  await reconciler.tick();
  assert.deepEqual(aws.managed('us-west-2', 0), [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`], 'both are lifted, and the address still wanted takes the free number');
  assert.deepEqual([f.state().refused, f.state().errors], [['198.51.100.1', other], ['AddressRefused']]);
  // The inventory cannot say what is ours: not one call, the last findings stay on record, and the state says why.
  // Nor can one that is older than half an hour, or has no date.
  for (const inventory of [{ errors: [{ region: 'eu-west-1', scope: 'ec2:DescribeInstances', error: 'x' }] }, { natGateways: undefined }, { at: new Date(now - 40 * 60_000).toISOString() }, { at: undefined }]) {
    writeAtomic(join(f.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: new Date(time + PASS_MS).toISOString(), errors: [], instances: [instance('us-west-2')], addresses: [], natGateways: [], ...inventory }));
    aws.calls.length = 0; time += PASS_MS;
    await reconciler.tick();
    assert.deepEqual([aws.calls, f.state().errors, f.state().regions[0].acls[0].inbound, f.state().at], [[], ['InventoryIncomplete'], [taker], new Date(time).toISOString()]);
  }
  // A never-block list that cannot be read lifts nothing and adds nothing: a deny is not removed because a setting could not be read.
  writeAtomic(join(f.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: new Date(time).toISOString(), errors: [], instances: [instance('us-west-2')], addresses: [], natGateways: [] }));
  aws.calls.length = 0;
  await createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2, neverBlock: () => ['not an address'] }).tick();
  assert.deepEqual([aws.calls, f.state().errors, aws.managed('us-west-2', 0)], [[], ['NeverBlockUnreadable'], [`in 1 deny ${taker}/32`, `out 1 deny ${taker}/32`]]);
});

test('a region where a deny was left stays looked at after its last instance stopped; pages of ACLs are all read', async (t) => {
  const f = fixture(t, { blocks: [block(taker)], inventory: { instances: [instance('us-west-2', 1), instance('eu-west-1', 2)] } });
  const aws = account({ 'us-west-2': [acl(1), acl(2), acl(3)], 'eu-west-1': [acl(4)] }, { pageSize: 2 });
  let time = now;
  const reconciler = createAwsBlocklist({ dataDir: f.dataDir, clock: () => time, ec2: aws.ec2 });
  await reconciler.tick();
  assert.deepEqual(aws.calls.filter((c) => c[1] === 'DescribeNetworkAcls'), [['eu-west-1', 'DescribeNetworkAcls', null], ['us-west-2', 'DescribeNetworkAcls', null], ['us-west-2', 'DescribeNetworkAcls', '2']]);
  assert.deepEqual([0, 1, 2].map((n) => aws.managed('us-west-2', n).length), [2, 2, 2]);
  // eu-west-1 has nothing running any more, and the address is unblocked: its deny there is still removed.
  writeAtomic(join(f.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at, errors: [], instances: [instance('us-west-2', 1)], addresses: [], natGateways: [] }));
  f.list([], 2);
  await reconciler.tick();
  assert.deepEqual([aws.managed('eu-west-1', 0), aws.managed('us-west-2', 0)], [[], []]);
  // With nothing left there, the region is not looked at again.
  aws.calls.length = 0; time += PASS_MS;
  await reconciler.tick();
  assert.deepEqual(aws.calls.map((c) => c[0]), ['us-west-2', 'us-west-2']);
});

test('what is its own to manage is a deny of every protocol for one IPv4 address, and the plan never leaves the range', () => {
  for (const [entry, address] of [[rule(10, false), taker], [rule(10, false, { CidrBlock: '203.0.113.7/24' }), null], [rule(10, false, { CidrBlock: '203.0.113.7' }), null], [rule(10, false, { RuleAction: 'allow' }), null],
    [rule(10, false, { Protocol: '6' }), null], [rule(10, false, { Protocol: -1 }), null], [rule(10, false, { Ipv6CidrBlock: '::/0' }), null], [rule(10, false, { CidrBlock: '0203.0.113.7/32' }), null],
    [rule(10, false, { CidrBlock: undefined }), null], [null, null], [{}, null]]) assert.equal(deniedAddress(entry), address, JSON.stringify(entry));
  assert.deepEqual([BLOCK_RULES.first, BLOCK_RULES.last], [1, 40]);
  // A range that is full of other people's rules: nothing is created, nothing is displaced, and the plan says there was no room.
  const full = Array.from({ length: 40 }, (_, k) => rule(k + 1, false, { RuleAction: 'allow' }));
  const plan = planAcl([...full, rule(40, true, { CidrBlock: `${other}/32` })], [taker, other]);
  assert.deepEqual([plan.create, plan.remove, plan.full, plan.inbound, plan.outbound, plan.foreign.length],
    [[{ number: 1, egress: true, address: taker }], [], [{ egress: false, address: taker }, { egress: false, address: other }], [], [other], 40]);
  // Twelve addresses into an empty range: 1 to 12 in each direction, and a second look plans nothing.
  const twelve = Array.from({ length: 12 }, (_, k) => `203.0.113.${k + 1}`), fresh = planAcl(defaults(), twelve);
  assert.deepEqual([fresh.create.length, fresh.create.every((c) => c.number >= 1 && c.number <= 12), fresh.remove, fresh.foreign], [24, true, [], []]);
  const after = planAcl([...defaults(), ...fresh.create.map((c) => rule(c.number, c.egress, { CidrBlock: `${c.address}/32` }))], twelve);
  assert.deepEqual([after.create, after.remove, after.inbound.length, after.outbound.length], [[], [], 12, 12]);
  // The same address twice in the range is the same address: both are left, none is added.
  const twice = planAcl([rule(10, false), rule(11, false), rule(10, true)], [taker]);
  assert.deepEqual([twice.create, twice.remove, twice.inbound, twice.outbound], [[], [], [taker], [taker]]);
  for (const entries of [undefined, null, 'x', [null, 'x', {}]]) assert.deepEqual(planAcl(entries, []).create, []);
});
