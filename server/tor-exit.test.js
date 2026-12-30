// The Tor sidecar's health check fetches a public site through an exit relay.
// It failed for minutes at a time, with Tor and Core fine, and each spell
// opened an incident. These tests follow one host from the probe to the
// incident: the spell that kept coming back opens nothing, and a Tor that is
// really broken is still reported, the stale network namespace as fast as ever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveIssues, reconcile } from './incidents.js';
import { advance, createTriage, settleOf, sort, SETTLE_SECONDS, TOR_EXIT_SETTLE_SECONDS } from './triage.js';
import { torExitOnly } from '../shared/evaluate.js';
import { reasonSites } from '../shared/fixtures/reason-sites.js';

const now = Date.parse('2026-12-29T23:11:21Z');
const SETTLE = SETTLE_SECONDS * 1000, SLOW = TOR_EXIT_SETTLE_SECONDS * 1000;
const TOR_EXIT = '["tor_exit",""]';

// As the console read them on a devnet validator on 2026-12-29 23:11 UTC,
// in the seventh minute of such a spell (names shortened).
const recorded = () => [
  { name: 'net-validators-013-core', repo: 'dashpay/dashd', image: 'dashpay/dashd:24', service: 'core', state: 'running', running: true, restarting: false, restarts: 0, startedAt: '2026-12-25T10:25:29.243186849Z', health: null },
  { name: 'net-validators-013-core_tor', repo: 'index.docker.io/osminogin/tor-simple', service: 'core_tor', state: 'running', running: true, restarting: false, restarts: 0, startedAt: '2026-12-25T10:25:29.43552025Z', health: 'unhealthy' },
];
// The one real failure on record (2026-11-25): Core stopped and started by
// hand, Tor not. Tor stays in the network namespace of the Core that is gone.
const stale = () => { const [core, tor] = recorded(); return [{ ...core, startedAt: '2026-12-29T08:59:29Z' }, { ...tor, startedAt: '2026-12-29T03:10:00Z' }]; };

// A host of the fixtures that has no fault of its own, given these containers.
const HOST = 'hp-masternode-3';
function issueOf(containers, ms = now) {
  const f = reasonSites(ms);
  const h = f.states.testnet.hosts.find((x) => x.name === HOST);
  if (containers) h.probe.data.containers = containers;
  const state = reconcile(null, deriveIssues({ ...f, now: ms }), ms);
  return state.issues.find((i) => i.code === 'host_health' && i.target === HOST) || null;
}

test('the evaluator tells a failing exit check from a Tor left behind by a restarted Core', () => {
  const [core, tor] = recorded();
  assert.equal(torExitOnly(tor, [core, tor]), true, 'Tor started after its Core: only its own check says anything');
  const [core2, tor2] = stale();
  assert.equal(torExitOnly(tor2, [core2, tor2]), false, 'Core started after its Tor: the stale network namespace');
  // What cannot be read is the ordinary fault.
  assert.equal(torExitOnly(tor, [tor]), false, 'no Core container');
  assert.equal(torExitOnly(tor, [{ ...core, running: false, state: 'exited' }, tor]), false, 'Core not running');
  assert.equal(torExitOnly(tor, [{ ...core, startedAt: undefined }, tor]), false, 'no start time of Core');
  assert.equal(torExitOnly({ ...tor, startedAt: '' }, [core, tor]), false, 'no start time of Tor');
  assert.equal(torExitOnly(tor, [core, { ...core, name: 'second' }, tor]), false, 'two running Cores');
  // A Core that was replaced can leave its old container behind, exited (seen on
  // two testnet hosts on 2026-12-30). It says nothing: the running one decides.
  const left = { ...core, name: 'net_old-validators-013-core', state: 'exited', running: false, startedAt: '2026-03-30T09:37:22Z' };
  assert.equal(torExitOnly(tor, [left, core, tor]), true, 'an exited Core beside the running one');
  assert.equal(issueOf([left, core, tor]).evidence.faults.includes(TOR_EXIT), true);
  // And with it, a running Core that started after its Tor is still the stale namespace.
  const [core3, tor3] = stale();
  assert.equal(torExitOnly(tor3, [left, core3, tor3]), false, 'an exited Core beside a Core restarted under its Tor');
  assert.equal(torExitOnly(tor3, [{ ...left, startedAt: '2026-12-29T09:30:00Z' }, core3, tor3]), false);
  const staleBeside = issueOf([left, core3, tor3]);
  assert.equal(staleBeside.evidence.faults.includes('["container","net-validators-013-core_tor"]'), true);
  assert.equal(staleBeside.evidence.faults.includes(TOR_EXIT), false);
  assert.equal(torExitOnly({ ...core, health: 'unhealthy' }, [core, tor]), false, 'another container');
  // Another container of the same image is not the sidecar: only the service `core_tor` is, which is what proves the fault over.
  const other = { ...tor, name: 'some-tor', service: 'tor' };
  assert.equal(torExitOnly(other, [core, { ...tor, health: 'healthy' }, other]), false, 'the same image under another service');
  assert.equal(torExitOnly({ ...tor, service: undefined }, [core, tor]), false, 'no service name');
  const beside = issueOf([core, { ...tor, health: 'healthy' }, other]);
  assert.deepEqual([beside.evidence.faults, settleOf(beside, SETTLE)], [['["container","some-tor"]'], SETTLE]);
  assert.equal(torExitOnly({ name: 'sick', repo: 'x/sick', running: true, health: 'unhealthy', startedAt: tor.startedAt }, [core, tor]), false);
});

test('the incident producer files the two as different faults, at the same severity', () => {
  assert.equal(issueOf(null), null, 'the fixture host has no fault of its own');
  const blip = issueOf(recorded());
  assert.deepEqual([blip.severity, blip.evidence.level, blip.evidence.faults], ['warning', 'warn', [TOR_EXIT]]);
  assert.deepEqual(blip.evidence.reasons, ['Tor sidecar net-validators-013-core_tor unhealthy: its check through an exit relay fails']);
  const real = issueOf(stale());
  assert.deepEqual([real.severity, real.evidence.level, real.evidence.faults], ['warning', 'warn', ['["container","net-validators-013-core_tor"]']]);
  assert.deepEqual(real.evidence.reasons, ['container net-validators-013-core_tor unhealthy']);
});

test('a failing exit check ends when the check passes, and not before', () => {
  const derive = (ms, containers) => { const f = reasonSites(ms); f.states.testnet.hosts.find((x) => x.name === HOST).probe.data.containers = containers; return deriveIssues({ ...f, now: ms }); };
  const of = (state) => state.issues.find((i) => i.code === 'host_health' && i.target === HOST);
  let state = reconcile(null, derive(now, recorded()), now);
  assert.equal(of(state).status, 'open');
  const [core, tor] = recorded();
  // Docker has not judged it yet: not a recovery.
  state = reconcile(state, derive(now + 60_000, [core, { ...tor, health: 'starting' }]), now + 60_000);
  assert.equal(of(state).status, 'open');
  state = reconcile(state, derive(now + 120_000, [core, { ...tor, health: 'healthy' }]), now + 120_000);
  assert.equal(of(state).status, 'resolved');
});

test('the spells that kept coming back open no incident; a Tor that stays broken still does', () => {
  const blip = issueOf(recorded());
  assert.equal(settleOf(blip, SETTLE), SLOW);
  // The longest spell seen was about twelve minutes. Looked at every half minute.
  let t = null;
  for (let ms = 0; ms <= 12 * 60_000; ms += 30_000) t = advance(t, sort([blip], []), now + ms, SETTLE);
  assert.deepEqual([t.episodes.length, Object.keys(t.pending)], [0, [blip.id]], 'twelve minutes of it: nothing opened');
  t = advance(t, sort([], []), now + 12 * 60_000 + 30_000, SETTLE);
  assert.deepEqual([t.episodes.length, Object.keys(t.pending).length], [0, 0], 'gone: it never was an incident');

  // It does not pass: an incident, fifteen minutes after it was first seen.
  t = null;
  for (let ms = 0; ms < SLOW; ms += 30_000) t = advance(t, sort([blip], []), now + ms, SETTLE);
  assert.equal(t.episodes.length, 0);
  t = advance(t, sort([blip], []), now + SLOW, SETTLE);
  assert.deepEqual([t.episodes.length, t.episodes[0].severity, t.episodes[0].issues], [1, 'warning', [blip.id]]);
});

test('the stale network namespace counts after the ordinary wait, as before', () => {
  const real = issueOf(stale());
  assert.equal(settleOf(real, SETTLE), SETTLE);
  let t = advance(null, sort([real], []), now, SETTLE);
  t = advance(t, sort([real], []), now + SETTLE - 1, SETTLE);
  assert.equal(t.episodes.length, 0);
  t = advance(t, sort([real], []), now + SETTLE, SETTLE);
  assert.deepEqual([t.episodes.length, t.episodes[0].severity, t.episodes[0].issues], [1, 'warning', [real.id]]);
});

test('only a host with nothing else wrong waits longer', () => {
  const blip = issueOf(recorded());
  const [core, tor] = recorded();
  // Another fault beside it: the host counts after the ordinary wait.
  const both = issueOf([core, tor, { name: 'net-validators-013-gateway', repo: 'dashpay/envoy', state: 'running', running: true, health: 'unhealthy' }]);
  assert.equal(both.evidence.faults.length, 2);
  assert.equal(settleOf(both, SETTLE), SETTLE);
  let t = advance(null, sort([both], []), now, SETTLE);
  t = advance(t, sort([both], []), now + SETTLE, SETTLE);
  assert.equal(t.episodes.length, 1);
  // A second fault that appears during the wait ends the wait: the same host, the same issue.
  t = advance(null, sort([blip], []), now, SETTLE);
  t = advance(t, sort([blip], []), now + 300_000, SETTLE);
  assert.equal(t.episodes.length, 0);
  t = advance(t, sort([{ ...both, id: blip.id }], []), now + 330_000, SETTLE);
  assert.equal(t.episodes.length, 1);
  // Core restarted during the wait: the fault becomes the ordinary one beside it, and counts at once.
  const turned = { ...blip, evidence: { ...blip.evidence, faults: ['["container","net-validators-013-core_tor"]', TOR_EXIT] } };
  t = advance(null, sort([blip], []), now, SETTLE);
  t = advance(t, sort([turned], []), now + 240_000, SETTLE);
  assert.equal(t.episodes.length, 1);
  // Other kinds of issue, and odd data, wait as they always did. No wait where there is none.
  for (const other of [{ ...blip, code: 'endpoint_failed' }, { ...blip, evidence: {} }, { ...blip, evidence: { faults: [] } }, { ...blip, evidence: { faults: 'x' } }, null, undefined])
    assert.equal(settleOf(other, SETTLE), SETTLE);
  assert.equal(settleOf(blip, 0), 0);
  assert.equal(settleOf(blip, 1800_000), 1800_000, 'never shorter than the ordinary wait');
});

test('the page counts such a host as not counted yet until its own wait is over', () => {
  const root = mkdtempSync(join(tmpdir(), 'tor-exit-'));
  try {
    const dataDir = join(root, 'data'), dir = join(root, 'hooks');
    mkdirSync(join(dataDir, 'incidents'), { recursive: true }); mkdirSync(dir);
    let clock = now;
    const blip = { ...issueOf(recorded()), scope: 'devnet-sotol' };
    const write = () => writeFileSync(join(dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt: new Date(clock).toISOString(), issues: [blip] }));
    const fired = [];
    write();
    const triage = createTriage({ dataDir, clock: () => clock, hooks: { fire: (...a) => { fired.push(a); return { seq: fired.length }; } }, hook: 'remediation',
      workersFile: join(dir, 'workers.json'), settleMs: SETTLE, log: () => {} });
    let view = triage.view({ full: true });
    assert.deepEqual([view.incidents.length, view.counts.new, view.counts.settling], [0, 0, 1]);
    clock = now + 600_000; write(); view = triage.view({ full: true });
    assert.deepEqual([view.incidents.length, view.counts.new, view.counts.settling, fired.length], [0, 0, 1, 0], 'ten minutes: still waiting, nobody woken');
    clock = now + SLOW; write(); view = triage.view({ full: true });
    assert.deepEqual([view.incidents.length, view.counts.settling, fired.length], [1, 0, 1], 'fifteen minutes: an incident, and the worker is woken');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
