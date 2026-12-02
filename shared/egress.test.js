import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inRange, ipv4, is, knowsInstances, knowsOurs, ourAddresses, peerIn, peerShare, validNeverBlock, EVIDENCE_HOSTS, GROUP, INVENTORY_MAX_AGE_MS, MAX_NEVER_BLOCK, REGION } from './egress.js';
import { neverBlockOf, readSettings, saveSettings, DEFAULT_SETTINGS, NEVER_BLOCK_UNREADABLE, validateSettings } from './settings.js';

test('settings: aws.neverBlock is a list of at most 100 IPv4 addresses or CIDRs, and optional', () => {
  const settings = (neverBlock) => validateSettings({ ...structuredClone(DEFAULT_SETTINGS), aws: { ...DEFAULT_SETTINGS.aws, ...(neverBlock === undefined ? {} : { neverBlock }) } });
  assert.equal('neverBlock' in settings(undefined).aws, false, 'left out when not set: settings saved before are as they were');
  assert.deepEqual(settings([]).aws.neverBlock, []);
  assert.deepEqual(settings(['198.51.100.7', ' 203.0.113.0/24 ', '192.0.2.1/32', '0.0.0.0/0', '10.1.2.3/08']).aws.neverBlock, ['198.51.100.7', '203.0.113.0/24', '192.0.2.1/32', '0.0.0.0/0', '10.1.2.3/8']);
  for (const bad of ['203.0.113.7', {}, [7], [null], ['2001:db8::/32'], ['::ffff:203.0.113.7'], ['203.0.113.0/33'], ['203.0.113.0/'], ['203.0.113.0/2/4'], ['203.0.113.0/-1'], ['203.0.113.0/1.5'], ['example.org'], ['203.0.113.07'], [''],
    Array.from({ length: MAX_NEVER_BLOCK + 1 }, () => '192.0.2.1')]) assert.throws(() => settings(bad), /aws\.neverBlock/, JSON.stringify(bad).slice(0, 60));
  assert.equal(validNeverBlock(Array.from({ length: MAX_NEVER_BLOCK }, () => '192.0.2.1')).length, 100);
  assert.deepEqual(validNeverBlock(undefined), []);
  for (const [address, range, inside] of [['203.0.113.7', '203.0.113.7', true], ['203.0.113.8', '203.0.113.7', false], ['203.0.113.7', '203.0.113.6/31', true], ['203.0.113.8', '203.0.113.6/31', false], ['203.0.113.7', '203.0.0.0/16', true],
    ['203.1.113.7', '203.0.0.0/16', false], ['255.255.255.255', '128.0.0.0/1', true], ['127.255.255.255', '128.0.0.0/1', false], ['1.2.3.4', '0.0.0.0/0', true], ['203.0.113.7', '203.0.113.77/24', true]]) assert.equal(inRange(address, range), inside, `${address} in ${range}`);
});

test('a never-block list that cannot be read is not an empty one, and does not take the other settings down with it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-')), path = join(dir, 'settings.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const said = [];
  t.mock.method(console, 'error', (line) => said.push(line));
  const doc = (aws = {}, more = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), operators: [{ id: 7, login: 'somebody', role: 'admin', networks: ['*'] }], ...more, aws: { ...DEFAULT_SETTINGS.aws, ...aws } });
  // What a reader gets: whether it is the file's, who the first account is, the list as the settings have it, and the list as whoever applies it must take it.
  const read = (content) => {
    if (content === undefined) rmSync(path, { force: true }); else writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
    const r = readSettings(path);
    return [r.fromFile, r.fileMissing, r.settings.operators[0].login, r.settings.aws.neverBlock, neverBlockOf(r)];
  };
  // No file is a new installation: nobody has said anything yet, which is an empty list.
  assert.deepEqual(read(undefined), [false, true, 'ktechmidas', undefined, []]);
  assert.deepEqual(read(doc()), [true, false, 'somebody', undefined, []]);
  assert.deepEqual(read(doc({ neverBlock: [] })), [true, false, 'somebody', [], []]);
  assert.deepEqual(read(doc({ neverBlock: ['192.0.2.0/24'] })), [true, false, 'somebody', ['192.0.2.0/24'], ['192.0.2.0/24']]);
  assert.deepEqual(said, []);
  // The list alone is wrong: the accounts and everything else are the file's, and the list is "cannot be read". Never the defaults, never [].
  for (const bad of [['192.0.2.0/24', 'not an address'], ['192.0.2.300'], 'text', {}, [7], null, Array.from({ length: MAX_NEVER_BLOCK + 1 }, () => '192.0.2.1')])
    assert.deepEqual(read(doc({ neverBlock: bad })), [true, false, 'somebody', NEVER_BLOCK_UNREADABLE, NEVER_BLOCK_UNREADABLE], JSON.stringify(bad).slice(0, 60));
  assert.match(said[0], /^settings: aws\.neverBlock.*the never-block list is taken as unreadable$/);
  // Whoever is handed that takes it as a list that cannot be read.
  assert.throws(() => validNeverBlock(NEVER_BLOCK_UNREADABLE), /aws\.neverBlock must be a list/);
  // A save of something else carries it through as the file has it: the entries somebody has to correct are still there, the change
  // is saved, and the list is as unreadable as it was.
  const raw = ['192.0.2.0/24', 'not an address'], onDisk = () => JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(doc({ neverBlock: raw })));
  const loaded = readSettings(path).settings;
  const saved = saveSettings(path, { ...loaded, pollSeconds: 45, operators: [...loaded.operators, { id: 8, login: 'another', role: 'viewer', networks: ['*'] }] });
  assert.deepEqual([saved.aws.neverBlock, saved.pollSeconds, onDisk().aws.neverBlock, onDisk().pollSeconds, onDisk().operators.map((o) => o.login)], [NEVER_BLOCK_UNREADABLE, 45, raw, 45, ['somebody', 'another']]);
  assert.deepEqual(read(onDisk()).slice(3), [NEVER_BLOCK_UNREADABLE, NEVER_BLOCK_UNREADABLE]);
  // Only a save that itself sets a list that is none is refused, and nothing is written. One that sets a list that is one puts it right.
  for (const bad of [['x'], 'text', { a: 1 }, [null]]) assert.throws(() => saveSettings(path, { ...loaded, aws: { ...loaded.aws, neverBlock: bad } }), /aws\.neverBlock/, JSON.stringify(bad));
  assert.deepEqual(onDisk().aws.neverBlock, raw);
  assert.deepEqual([saveSettings(path, { ...loaded, aws: { ...loaded.aws, neverBlock: ['192.0.2.0/24'] } }).aws.neverBlock, onDisk().aws.neverBlock], [['192.0.2.0/24'], ['192.0.2.0/24']]);
  // The file was corrected between the read and the save: what it holds now is what is kept, and it is a list again. Or it says nothing of it any more.
  writeFileSync(path, JSON.stringify(doc({ neverBlock: ['198.51.100.7'] })));
  assert.deepEqual([saveSettings(path, loaded).aws.neverBlock, onDisk().aws.neverBlock], [['198.51.100.7'], ['198.51.100.7']]);
  writeFileSync(path, JSON.stringify(doc()));
  assert.deepEqual(['neverBlock' in saveSettings(path, loaded).aws, 'neverBlock' in onDisk().aws], [false, false]);
  // With no file to carry it from, the save is refused: a list that could not be read must not become no list.
  for (const gone of ['{', '[]', '{"aws":7}']) { writeFileSync(path, gone); assert.throws(() => saveSettings(path, loaded), /aws\.neverBlock cannot be carried over/); }
  rmSync(path);
  assert.throws(() => saveSettings(path, loaded), /aws\.neverBlock cannot be carried over/);
  // A file that cannot be read, or is wrong in another place as well: the defaults stand in, and they have no list. That is not an empty one either.
  for (const broken of ['{', '', '[]', doc({ neverBlock: ['x'] }, { pollSeconds: 1 }), doc({}, { pollSeconds: 1 }), doc({ neverBlock: ['192.0.2.1'] }, { operators: [] })])
    assert.deepEqual(read(broken), [false, false, 'ktechmidas', undefined, NEVER_BLOCK_UNREADABLE], JSON.stringify(broken).slice(0, 60));
});

test('how much of a rise an address would explain at the rate it is taking: its counting hosts in that region, for six hours, over the excess', () => {
  const share = (rate, excess = 180e9) => peerShare({ region: 'us-west-2', countingHosts: 3, sentBytes: 1, bytesPerSecond: rate }, excess);
  // 7.7 MB/s for six hours is 166 GB of a rise of 180 GB. The reviewer's bystander, at 400 kB/s, is a twentieth of it.
  assert.deepEqual([share(7_700_000), share(400_000), share(0), share(90_000_000)], [0.924, 0.048, 0, 1]);
  // To four decimals and never rounded up: what is compared with a fifth is not made a fifth by rounding.
  assert.deepEqual([share(1_625_000), share(1_666_666), share(1_666_667), share(1_666_250), share(7_700_000, 1800e9), share(1, 1)], [0.195, 0.1999, 0.2, 0.1999, 0.0924, 1]);
  // No excess, or figures that are none: no share. What has been sent is no part of it: that is `takenBytes`, beside it.
  for (const [here, excess] of [[{ bytesPerSecond: 7_700_000 }, 0], [{ bytesPerSecond: 7_700_000 }, -1], [{ bytesPerSecond: 7_700_000 }, undefined], [{ bytesPerSecond: 7_700_000 }, '180e9'], [{ bytesPerSecond: 7_700_000 }, NaN],
    [{}, 180e9], [null, 180e9], [undefined, 180e9], [{ bytesPerSecond: '7700000' }, 180e9], [{ bytesPerSecond: -5 }, 180e9], [{ sentBytes: 900e9 }, 180e9]]) assert.equal(peerShare(here, excess), 0, JSON.stringify([here, excess]));
  // Where a peer is weighed: in a region where three of its counting hosts are, with the figures of those hosts.
  const west = { region: 'us-west-2', countingHosts: 3, sentBytes: 6e9, bytesPerSecond: 1_500_000 }, peer = { regions: [{ region: 'eu-west-1', countingHosts: 2, sentBytes: 90e9, bytesPerSecond: 15_000_000 }, west] };
  assert.deepEqual([peerIn(peer, 'us-west-2'), peerIn(peer, 'eu-west-1'), peerIn(peer, 'ap-south-1'), peerIn({}, 'us-west-2'), peerIn(null, 'us-west-2'), peerIn({ regions: 'x' }, 'us-west-2'), peerIn({ regions: [null] }, 'us-west-2'), EVIDENCE_HOSTS],
    [west, null, null, null, null, null, null, 3]);
});

test('an inventory says which addresses are ours only when every listing that names one answered, and not long ago', () => {
  const now = Date.parse('2026-12-02T10:20:00Z'), at = (ms) => new Date(ms).toISOString();
  const inventory = { at: at(now), errors: [], instances: [{ publicIp: '198.51.100.1', privateIp: '10.0.0.1' }, { publicIp: null, privateIp: '10.0.0.2' }, null], addresses: [{ publicIp: '198.51.100.200' }], natGateways: [{ publicIp: '198.51.100.201' }, {}] };
  assert.deepEqual([...ourAddresses(inventory)].sort(), ['10.0.0.1', '10.0.0.2', '198.51.100.1', '198.51.100.200', '198.51.100.201']);
  assert.deepEqual([knowsOurs(inventory, now), knowsInstances(inventory, now)], [true, true]);
  for (const [why, changed, ours, instances] of [['a day old', { at: at(now - 86400_000) }, false, false], ['31 minutes old', { at: at(now - INVENTORY_MAX_AGE_MS - 60_000) }, false, false], ['29 minutes old', { at: at(now - INVENTORY_MAX_AGE_MS + 60_000) }, true, true],
    ['dated ahead', { at: at(now + 5 * 60_000) }, false, false], ['a clock a few seconds ahead', { at: at(now + 30_000) }, true, true], ['no date', { at: undefined }, false, false], ['not a date', { at: 'now' }, false, false],
    ['the addresses did not answer', { errors: [{ scope: 'ec2:DescribeAddresses' }] }, false, true], ['the NAT gateways did not answer', { errors: [{ scope: 'ec2:DescribeNatGateways' }] }, false, true],
    ['the instances did not answer', { errors: [{ scope: 'ec2:DescribeInstances' }] }, false, false], ['the regions did not answer', { errors: [{ scope: 'ec2:DescribeRegions' }] }, false, false],
    ['a listing that names no address did not answer', { errors: [{ scope: 'ecr:DescribeImages' }, null] }, true, true], ['no addresses at all', { addresses: undefined }, false, true], ['no errors recorded', { errors: undefined }, false, false]])
    assert.deepEqual([knowsOurs({ ...inventory, ...changed }, now), knowsInstances({ ...inventory, ...changed }, now)], [ours, instances], why);
  for (const none of [null, undefined, 'x', {}]) assert.deepEqual([knowsOurs(none, now), knowsInstances(none, now), ourAddresses(none).size], [false, false, 0]);
});

test('a form is asked of text only', () => {
  // The word "undefined" has the form of a network's tag: a value that is not there must not be read as it.
  assert.equal(GROUP.test(undefined), true);
  for (const v of [undefined, null, 7, ['testnet'], {}]) assert.deepEqual([is(GROUP, v), is(REGION, v)], [false, false], String(v));
  assert.deepEqual([is(GROUP, 'testnet'), is(GROUP, 'not a network'), is(REGION, 'us-west-2'), is(REGION, 'testnet')], [true, false, true, false]);
  for (const [v, kept] of [['203.0.113.7', '203.0.113.7'], ['203.0.113.07', null], ['::ffff:203.0.113.7', null], ['203.0.113.7/32', null], [undefined, null], [7, null]]) assert.equal(ipv4(v), kept, String(v));
});
