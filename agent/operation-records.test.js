import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOps } from './ops.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'records-'));
  const data = join(root, 'data'), priv = join(root, 'private');
  const dirs = { data, private: priv, state: join(data, 'state'), requests: join(data, 'requests'), ops: join(data, 'ops'), work: join(priv, 'work') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const spawned = [], logs = [], started = [];
  const devnetsImpl = { registry: () => ({}), executeUpgrade: async (r) => { started.push(r.id); }, executeDelete: async (r) => { started.push(r.id); } };
  const ops = createOps({ settings: () => structuredClone(DEFAULT_SETTINGS), dirs, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: '/usr/local/bin/dashnet',
    log: (l) => logs.push(l), spawnImpl: (bin) => { spawned.push(bin); throw new Error('spawned'); }, devnetsImpl });
  const put = (r, name = r.id) => writeFileSync(join(dirs.ops, `${name}.json`), JSON.stringify(r));
  return { root, dirs, ops, put, spawned, logs, started, settle: () => new Promise((res) => setTimeout(res, 50)), end: () => rmSync(root, { recursive: true, force: true }) };
}
const record = (more = {}) => {
  const id = randomUUID();
  return { id, network: 'devnet-x', actor: { id: 1, login: 'x' }, status: 'confirmed', steps: [], request: { id, network: 'devnet-x', action: 'delete-devnet', nodes: [] }, ...more };
};

test('a record the agent would have written is run', async () => {
  const t = setup();
  try { const r = record(); t.put(r); t.ops.tick(); await t.settle(); assert.deepEqual(t.started, [r.id]); } finally { t.end(); }
});

test('a record that names a program, a path or an id of its own is not run', async () => {
  const t = setup();
  try {
    const outside = join(t.dirs.data, 'program');
    const other = record();
    const bad = [
      record({ binary: outside }), record({ binary: `${t.dirs.work}/../../data/program` }), record({ binary: 'sh' }), record({ binary: ['sh'] }),
      record({ artifacts: { bin: outside } }), record({ execId: '../../data/x' }), record({ attempt: '../../../data/x' }),
      record({ network: '../../data/x', request: { network: '../../data/x', action: 'delete-devnet' } }), record({ network: 'devnet-y' }),
    ];
    for (const r of bad) t.put(r);
    t.put({ ...other, id: '../../data/x' }, other.id);
    t.put(record(), 'not-an-id');
    t.ops.tick(); t.ops.tick(); await t.settle();
    assert.deepEqual(t.started, []); assert.deepEqual(t.spawned, []);
    assert.equal(t.logs.filter((l) => /not run: unexpected/.test(l)).length, bad.length + 2, 'each is logged once');
  } finally { t.end(); }
});

test('the programs the agent itself records are accepted', async () => {
  const t = setup();
  try {
    const a = record(), b = record({ network: 'devnet-z' });
    a.binary = join(t.dirs.work, a.id, '1', 'dashnet'); b.request.network = 'devnet-z'; b.artifacts = { bin: join(t.dirs.private, 'devnets', 'devnet-z', 'dashnet.upgrade-1') };
    b.execId = `${b.id}.1767300000000`; b.attempt = 2;
    t.put(a); t.put(b); t.ops.tick(); await t.settle();
    assert.deepEqual(t.started.sort(), [a.id, b.id].sort());
  } finally { t.end(); }
});

test('a request cannot choose where its record is written', () => {
  const t = setup();
  try {
    writeFileSync(join(t.dirs.requests, 'a.json'), JSON.stringify({ type: 'create', id: '../../private/hostkeys', network: 'testnet', action: 'upgrade', actor: { id: DEFAULT_SETTINGS.operators[0].id, login: 'x' } }));
    t.ops.tick();
    assert.equal(existsSync(join(t.dirs.private, 'hostkeys.json')), false);
    assert.deepEqual(readdirSync(t.dirs.ops), []);
  } finally { t.end(); }
});

test('web gets the operation records read-only', () => {
  const compose = readFileSync(new URL('../deploy/compose.yml', import.meta.url), 'utf8');
  const web = compose.slice(compose.indexOf('\n  web:\n'), compose.indexOf('\n  agent:\n'));
  assert.match(web, /"\/srv\/dash-status\/data\/ops:\/data\/ops:ro"/);
});
