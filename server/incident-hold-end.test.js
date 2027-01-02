// What a host's case has when a hold ends. Three times in nine days a host in
// order was filed as a critical incident 23 minutes after the operation that
// built it (devnet-sotol validators-001 on 2026-12-25, devnet-mezcal
// validators-011 on 2027-01-01, devnet-sotol wallet-001 on 2027-01-02). Each
// time one fault was left when the hold ended: the engine's `-render` helper
// container, read under the hold in the second it was removed. Nothing proves
// a container that is gone healthy, so the case waited for ten quiet samples
// (ten minutes), and triage counts a fault after three.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveIssues, reconcile, QUIET_SAMPLES } from './incidents.js';
import { advance, sort, SETTLE_SECONDS } from './triage.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

const now = Date.parse('2027-01-02T06:00:00Z'), MIN = 60_000, settle = SETTLE_SECONDS * 1000;
const stamp = (ms) => new Date(ms).toISOString();
const settings = (overrides = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), networks: [{ name: 'devnet-sotol', chainType: 'devnet', coreNetwork: 'devnet-sotol', endpoints: [], ...overrides }] });
const host = (ms, containers, data = {}, probe = {}) => ({ name: 'wallet-001', instanceId: 'i-wallet', state: 'running', role: 'service',
  probe: { at: stamp(ms), ok: true, data: { containers, errors: [], ...data }, ...probe } });
const network = (ms, hosts) => ({ generatedAt: stamp(ms), discovery: { at: stamp(ms), error: null }, hosts, endpoints: [] });
// The container faults the case of wallet-001 had: the engine's helper in the
// second it is removed, and the Explorer's API between two images.
const render = { name: 'dashnet-76f35f2c53-wallet-001-render', state: 'removing', running: false, service: null, restartPolicy: 'no' };
const apiDown = { name: 'devnet-services-explorer-api-1', repo: 'pshenmic/platform-explorer-api', service: 'explorer-api', state: 'exited', exitCode: 1, running: false };
const apiUp = { name: 'devnet-services-explorer-api-1', repo: 'pshenmic/platform-explorer-api', service: 'explorer-api', state: 'running', running: true, restarting: false, restarts: 0 };
const coreUp = { name: 'devnet-core-1', repo: 'dashpay/dashd', service: 'core', state: 'running', running: true, restarting: false, restarts: 0 };
const coreDown = { ...coreUp, state: 'exited', exitCode: 1, running: false };
const torDown = { name: 'devnet-core_tor-1', repo: 'dashpay/tor', service: 'core_tor', state: 'exited', exitCode: 1, running: false };
const HELD = { lifecycle: { status: 'services' } };
const key = (name) => JSON.stringify(['container', name]);
const INSIGHT = JSON.stringify(['insight_query', '']);
const insight = (ok) => ({ insight: { syncStatus: 'finished', blocks: 100, query: { ok } } });

// One cycle of the incident producer and one look of triage, a minute apart.
function run() {
  let state = null, triage = null;
  const step = (minute, containers, { held = false, data = {}, probe = {}, probeAt = minute } = {}) => {
    const ms = now + minute * MIN;
    state = reconcile(state, deriveIssues({ settings: settings(held ? HELD : {}), states: { 'devnet-sotol': network(ms, [host(now + probeAt * MIN, containers, data, probe)]) }, now: ms }), ms);
    triage = advance(triage, sort(state.issues, []), ms, settle);
    return state.issues.find((i) => i.code === 'host_health');
  };
  // The network's own incidents: nothing else is observed here (no CI, no AWS), and triage says so.
  return { step, incidents: () => triage.episodes.filter((e) => e.kind === 'Network') };
}

test('the engine\'s helper, read while it was removed under a hold and gone from Docker\'s listing after it, ends with the hold; no incident opens', () => {
  const { step, incidents } = run();
  let issue = step(0, [render], { held: true });
  assert.deepEqual([issue.status, issue.suppressed, issue.severity, issue.revision], ['open', true, 'critical', undefined]);
  issue = step(1, [apiDown], { held: true });
  assert.deepEqual(issue.evidence.faults, [key(render.name), key(apiDown.name)], 'under a hold the case keeps every fault it read');
  issue = step(2, [apiUp], { held: true });
  assert.deepEqual([issue.status, issue.suppressed, issue.heldFaults], ['open', true, [key(render.name)]], 'a hold ends nothing; only the helper is marked');
  // The hold is over, and the newest report is still the one taken under it: that is no observation of the host after the change.
  issue = step(3, [apiUp], { probeAt: 2 });
  assert.equal(issue.status, 'open', 'a sample measured during the hold ends nothing');
  // The Explorer's API is listed and runs (its own proof), the helper is not listed any more.
  issue = step(4, [apiUp]);
  assert.deepEqual([issue.status, issue.resolutionEvidence, issue.heldFaults], ['resolved', { reason: 'absent_after_hold', faults: [key(render.name)] }, undefined]);
  for (let minute = 5; minute <= 4 + QUIET_SAMPLES; minute++) step(minute, [apiUp]);
  assert.deepEqual(incidents(), [], 'a host in order after the operation that built it is no incident');
});

test('a host that is still down when the hold ends is released as before: open, critical, and an incident once it has lasted', () => {
  const { step, incidents } = run();
  step(0, [render, coreDown], { held: true });
  step(1, [coreDown], { held: true });
  const issue = step(2, [coreDown]);
  assert.deepEqual([issue.status, issue.suppressed, issue.severity, issue.revision], ['open', false, 'critical', 1]);
  assert.deepEqual([issue.evidence.faults, issue.evidence.reasons], [[key(coreDown.name)], ['container devnet-core-1 exited (exit 1)']], 'the case says what the host has now, not the helper the operation removed');
  assert.equal(issue.heldFaults, undefined);
  step(3, [coreDown]); step(4, [coreDown]);
  assert.deepEqual(incidents(), [], 'not before it has lasted');
  step(5, [coreDown]);
  assert.deepEqual(incidents().map((e) => [e.title, e.severity, e.revision]), [['devnet-sotol', 'critical', 1]], 'three minutes after the hold, as before');
});

test('a service whose container stopped under the hold and was removed without a replacement is still reported: only the helper is dropped', () => {
  // Core runs, its Tor sidecar exited during the operation and is gone afterwards. No rule reports a sidecar
  // that is missing, so its last reading is all there is: it stays for the quiet samples, as before.
  const { step, incidents } = run();
  step(0, [render, coreUp, torDown], { held: true });
  let issue = step(1, [coreUp, torDown], { held: true });
  assert.deepEqual(issue.heldFaults, [key(render.name)]);
  issue = step(2, [coreUp]);
  assert.deepEqual([issue.status, issue.suppressed, issue.severity, issue.evidence.faults.includes(key(torDown.name))], ['open', false, 'critical', true]);
  for (let minute = 3; minute <= 5; minute++) issue = step(minute, [coreUp]);
  assert.equal(issue.status, 'open');
  assert.deepEqual(incidents().map((e) => [e.severity, (Date.parse(e.openedAt) - now) / MIN]), [['critical', 5]], 'an incident three minutes after the hold, as before');
  // A container that only bears the helper's name, or is a compose service, or is not being removed, is no helper.
  for (const lookalike of [{ ...render, service: 'render' }, { ...render, state: 'exited', exitCode: 1 }, { ...render, name: 'core-render' }, { ...render, name: 'dashnet-76f35f2c53-wallet-001-core' }]) {
    const other = run();
    other.step(0, [lookalike], { held: true });
    issue = other.step(1, []);
    assert.deepEqual([issue.status, issue.heldFaults], ['open', undefined], JSON.stringify(lookalike));
  }
  // The helper's name read again under the same hold on something that is no helper: the mark goes, the fault stays.
  for (const lookalike of [{ ...render, service: 'render', state: 'exited', exitCode: 1 }, { ...render, state: 'exited', exitCode: 1 }]) {
    const other = run();
    assert.deepEqual(other.step(0, [render], { held: true }).heldFaults, [key(render.name)]);
    assert.equal(other.step(1, [lookalike], { held: true }).heldFaults, undefined, JSON.stringify(lookalike));
    for (let minute = 2; minute <= 5; minute++) issue = other.step(minute, []);
    assert.deepEqual([issue.status, issue.severity, issue.evidence.faults], ['open', 'critical', [key(render.name)]]);
    assert.deepEqual(other.incidents().map((e) => e.severity), ['critical']);
  }
  // The same for a container of that name that is no fault at all (a compose container that was only created
  // reads as information): listed as something else, the mark is gone, and the old reading takes the quiet samples.
  const created = run();
  created.step(0, [render], { held: true });
  assert.equal(created.step(1, [{ ...render, service: 'render', state: 'created' }], { held: true }).heldFaults, undefined);
  issue = created.step(2, []);
  assert.deepEqual([issue.status, issue.suppressed, issue.evidence.faults], ['open', false, [key(render.name)]]);
});

test('a host that cannot be observed when the hold ends, or whose probe could not list the containers, drops nothing', () => {
  const failed = { probe: { ok: false, error: 'ssh: connect timed out', data: undefined } };
  const { step, incidents } = run();
  step(0, [render, coreDown], { held: true });
  let issue = step(1, [], failed);
  assert.deepEqual([issue.status, issue.suppressed, issue.severity], ['open', false, 'critical']);
  assert.ok([render, coreDown].every((k) => issue.evidence.faults.includes(key(k.name))), 'no valid report, nothing is called absent');
  for (let minute = 2; minute <= 4; minute++) step(minute, [], failed);
  assert.deepEqual(incidents().map((e) => e.severity), ['critical'], 'and it is an incident three minutes after the hold');
  // A probe that succeeded and could not list the containers (agent/probe.py: `containers` null, the failure
  // among its `errors`) reports no container fault. That is not Docker saying that the helper is gone.
  const partial = run();
  partial.step(0, [render], { held: true });
  for (let minute = 1; minute <= 4; minute++) {
    issue = partial.step(minute, null, { data: { errors: ['docker: timed out'] } });
    assert.deepEqual([issue.status, issue.suppressed, issue.evidence.faults], ['open', false, [key(render.name)]]);
  }
  // The same host with a listing that does not have the helper: that is what ends the case.
  const other = run();
  other.step(0, [render], { held: true });
  issue = other.step(1, []);
  assert.deepEqual([issue.status, issue.resolutionEvidence.reason], ['resolved', 'absent_after_hold']);
});

test('no other kind of fault is ended this way: a check that failed under the hold and was not made after it stays open', () => {
  // agent/probe.py gives the Insight query `ok: null`, and no error, when it could not be made; the evaluator
  // reports only `false`. A report without the fault is then no report that the query works.
  const { step, incidents } = run();
  step(0, [render], { held: true, data: insight(false) });
  let issue = step(1, [], { held: true, data: insight(false) });
  assert.deepEqual([issue.heldFaults, issue.evidence.faults], [[key(render.name)], [key(render.name), INSIGHT].sort()]);
  for (let minute = 2; minute <= 5; minute++) {
    issue = step(minute, [], { data: insight(null) });
    assert.deepEqual([issue.status, issue.suppressed, issue.severity], ['open', false, 'critical'], `minute ${minute}`);
  }
  assert.deepEqual(incidents().map((e) => e.severity), ['critical'], 'three minutes after the hold, as before');
  // Proven by its own rule, it ends at once, as before.
  assert.equal(step(6, [], { data: insight(true) }).status, 'resolved');
});

test('a helper that was read outside a hold is not ended by a hold: it takes the quiet samples, as before', () => {
  const { step } = run();
  let issue = step(0, [render]);
  assert.deepEqual([issue.suppressed, issue.revision, issue.heldFaults], [false, 1, undefined]);
  issue = step(1, [render], { held: true });
  assert.equal(issue.heldFaults, undefined, 'it was a fault before the hold');
  step(2, [], { held: true });
  issue = step(3, []);
  assert.deepEqual([issue.status, issue.suppressed, issue.evidence.faults], ['open', false, [key(render.name)]]);
  for (let minute = 4; minute < 3 + QUIET_SAMPLES - 1; minute++) assert.equal(step(minute, []).status, 'open');
  issue = step(3 + QUIET_SAMPLES - 1, []);
  assert.deepEqual([issue.status, issue.resolutionEvidence.reason], ['resolved', 'quiet']);
});
