import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { collectKeys, keyScope, startKeyService } from './devnet-keys.js';
import { requestDevnetKeys } from '../server/devnet-keys.js';
import { keySelection } from '../shared/devnet-keys.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

test('collector scopes identities, rejects busy/deleted networks and rechecks grants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'key-scope-'));
  const dataDir = join(root, 'data'), privateDir = join(root, 'agent'), work = join(privateDir, 'devnets/devnet-sakura');
  mkdirSync(work, { recursive: true }); mkdirSync(join(dataDir, 'ops'), { recursive: true });
  const write = (path, value) => writeFileSync(path, JSON.stringify(value));
  const settings = { ...structuredClone(DEFAULT_SETTINGS), operators: [...DEFAULT_SETTINGS.operators, { id: 77, login: 'fixture', role: 'operator', networks: ['devnet-sakura'] }] };
  const settingsPath = join(dataDir, 'settings.json'), registryPath = join(dataDir, 'devnets.json');
  write(settingsPath, settings); write(registryPath, { 'devnet-sakura': { status: 'ready', coreNetwork: 'sakura' } });
  write(join(work, 'deployment.json'), { id: 'plan', coreNetwork: 'sakura', targets: [
    { name: 'v1', role: 'validator', instanceId: 'i-v1', sshAddress: '192.0.2.1' }, { name: 'w1', role: 'wallet', instanceId: 'i-w1', sshAddress: '192.0.2.2' },
  ] });
  write(join(work, 'deployed.1.json'), { deployment: { planId: 'plan', nodes: { v1: { proTxHash: 'tx', operatorPublicKey: 'pub', platformNodeId: 'node' } } } });
  const args = { dataDir, privateDir, network: 'devnet-sakura', user: { id: 77 } };
  try {
    assert.equal(keyScope(dataDir, privateDir, args.network, args.user).validators.length, 1);
    assert.throws(() => keyScope(dataDir, privateDir, '../sakura', args.user));
    assert.throws(() => keyScope(dataDir, privateDir, args.network, { id: 88 }));
    const read = async host => host.role === 'wallet' ? { validators: { v1: { votingPrivateKey: 'fixture' } }, networkKeys: {} } : { operatorPrivateKey: 'fixture-bls' };
    const data = await collectKeys({ ...args, read }); assert.equal(data.validators[0].votingPrivateKey, 'fixture');
    // Only what was asked for is read and returned; a wrong name is said to be wrong.
    const hosts = [], full = async (host) => { hosts.push(host.name); return host.role === 'wallet' ? { validators: { v1: { votingAddress: 'yV', votingPrivateKey: 'V', ownerPrivateKey: 'O' } }, networkKeys: { payoutPrivateKey: 'P', sporkPrivateKey: 'S', payoutAddress: 'yP' } } : { operatorPrivateKey: 'B', platformNodePrivateKey: 'N' }; };
    const some = await collectKeys({ ...args, want: { keys: ['voting', 'payout'], nodes: ['v1'] }, read: full });
    assert.deepEqual(some.validators, [{ name: 'v1', proTxHash: 'tx', operatorPublicKey: 'pub', platformNodeId: 'node', votingAddress: 'yV', votingPrivateKey: 'V' }]);
    assert.deepEqual(some.networkKeys, { payoutPrivateKey: 'P', payoutAddress: 'yP' });
    assert.deepEqual(hosts, ['w1'], 'a validator is not read for a key it does not hold');
    const one = await collectKeys({ ...args, want: { keys: ['operator'] }, read: full });
    assert.deepEqual([one.validators[0].operatorPrivateKey, one.validators[0].platformNodePrivateKey, one.validators[0].votingPrivateKey], ['B', undefined, undefined]);
    await assert.rejects(collectKeys({ ...args, want: { nodes: ['v9'] }, read: full }), { code: 'key-nodes' });
    // Web and the key service over their socket: an empty body is every key, as the page asks for it.
    if (process.platform !== 'win32') {
      const socketPath = join(root, 'keys.sock');
      let hold = null;
      const service = startKeyService({ dataDir, privateDir, socketPath, read: async (host) => { await hold; return full(host); } }); await once(service, 'listening');
      try {
        const all = await requestDevnetKeys(socketPath, args.network, args.user, keySelection({}));
        assert.deepEqual([all.validators[0].votingPrivateKey, all.validators[0].operatorPrivateKey, all.networkKeys.sporkPrivateKey], ['V', 'B', 'S']);
        const voting = await requestDevnetKeys(socketPath, args.network, args.user, keySelection({ keys: ['voting'] }));
        assert.deepEqual([voting.validators[0].votingPrivateKey, voting.validators[0].ownerPrivateKey, voting.networkKeys.sporkPrivateKey], ['V', undefined, undefined]);
        await assert.rejects(requestDevnetKeys(socketPath, args.network, args.user, keySelection({ nodes: ['v9'] })), { code: 'key-nodes' });
        // The first read is held open, so the other one of the two finds the service busy.
        let release; hold = new Promise((r) => { release = r; });
        const two = [1, 2].map(() => requestDevnetKeys(socketPath, args.network, args.user, keySelection({})).then(() => 'read', (e) => e.code));
        assert.equal(await Promise.race(two), 'key-service-busy');
        release();
        assert.deepEqual((await Promise.all(two)).sort(), ['key-service-busy', 'read']);
      } finally { service.close(); }
    }
    // An API token: its own grant decides, within what its account may do.
    const token = (grant, id = 77) => ({ id, grant });
    assert.equal(keyScope(dataDir, privateDir, args.network, token({ role: 'viewer', networks: ['*'], devnetKeys: true })).validators.length, 1);
    for (const user of [token({ role: 'admin', networks: ['*'] }), token({ role: 'operator', networks: ['devnet-x'], devnetKeys: true }), token({ role: 'viewer', networks: ['*'], devnetKeys: true }, 88)]) {
      assert.throws(() => keyScope(dataDir, privateDir, args.network, user));
    }
    write(join(dataDir, 'ops/running.json'), { network: args.network, status: 'running' });
    await assert.rejects(collectKeys({ ...args, read })); rmSync(join(dataDir, 'ops/running.json'));
    await assert.rejects(collectKeys({ ...args, read: async (...a) => { const value = await read(...a); write(settingsPath, { ...settings, operators: DEFAULT_SETTINGS.operators }); return value; } }));
    write(settingsPath, settings); write(registryPath, { 'devnet-sakura': { status: 'deleted' } });
    assert.throws(() => keyScope(dataDir, privateDir, args.network, args.user));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
