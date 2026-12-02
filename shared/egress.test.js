import test from 'node:test';
import assert from 'node:assert/strict';
import { inRange, ipv4, is, knowsInstances, knowsOurs, ourAddresses, validNeverBlock, GROUP, INVENTORY_MAX_AGE_MS, MAX_NEVER_BLOCK, REGION } from './egress.js';
import { DEFAULT_SETTINGS, validateSettings } from './settings.js';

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
