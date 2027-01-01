// A runner stopped on purpose while a Platform release builds is no "CI runner unavailable";
// the same runner down for any other reason, or for longer than the stop can last, still is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveIssues, reconcile, loadIncidentState, releaseNeed, RELEASE_YIELD_LIMIT_MS } from './incidents.js';
import { cycle } from './incident-service.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

const stamp = (ms) => new Date(ms).toISOString();
const MIN = 60_000;
// As the console had it on 2027-01-01 (Platform v5.2.0-dev.5, run 53060518757): the host's
// report of 00:26:01Z, the release jobs made at 00:18:39Z, one running, one waiting.
const measured = Date.parse('2027-01-01T00:26:01Z');
const stopped = { host: 'ubuntu-runner-1', name: 'dash-ci-runner-2', container: 'dash-ci-runner-2', kind: 'docker', status: 'error',
  error: 'RuntimeError: no runner registration (.runner) in /runner', containerState: { status: 'exited', startedAt: '2026-12-31T06:31:14.253867444Z', restarts: 0 }, job: null };
const ciAt = (ms, runner = stopped, host = 'ubuntu-runner-1') => ({ reporters: [{ id: host }],
  hosts: [{ id: host, receivedAt: stamp(ms + 1000), measuredAt: stamp(ms), disks: [{ path: '/', total: 100, free: 50 }], memTotal: 100, memUsed: 40 }],
  runners: [{ ...runner, host, receivedAt: stamp(ms + 1000) }], recent: [] });
const npm = { id: 164306186021, repo: 'dashpay/platform', status: 'in_progress', labels: ['self-hosted', 'Linux', 'X64', 'platform-release-53060518757-1-npm'],
  runner: 'platform-release-164306186021-bc68b1322702', createdAt: '2027-01-01T00:18:39Z', queuedAt: '2027-01-01T00:18:39Z', startedAt: '2027-01-01T00:19:21Z' };
const kotlin = { id: 164306186374, repo: 'dashpay/platform', status: 'queued', labels: ['self-hosted', 'Linux', 'X64', 'platform-release-53060518757-1-kotlin'],
  runner: null, createdAt: '2027-01-01T00:18:39Z', queuedAt: '2027-01-01T00:18:39Z', startedAt: null };
const derive = (ms, ci, ciJobs) => deriveIssues({ settings: { ...DEFAULT_SETTINGS, networks: [] }, states: {}, ci, ciJobs, now: ms + 9000 });
const offline = (d) => d.issues.filter((i) => i.code === 'runner_offline').map((i) => [i.scope, i.target, i.severity]);
const filed = [['ubuntu-runner-1', 'dash-ci-runner-2', 'warning']];

test('the runner stopped for a release build is not filed while a release job waits or runs', () => {
  assert.deepEqual(offline(derive(measured, ciAt(measured), [npm, kotlin])), []);
  assert.deepEqual(offline(derive(measured, ciAt(measured), [kotlin])), [], 'a job that waits is enough');
  assert.deepEqual(offline(derive(measured, ciAt(measured), [npm])), [], 'so is one that runs');
  // The service starts the runner some minutes after the last release job ended (2026-12-29: cancelled 15:15, started 15:17:08).
  const ended = { id: npm.id, repo: npm.repo, labels: npm.labels, createdAt: npm.createdAt, queuedAt: npm.queuedAt, startedAt: npm.startedAt, completedAt: stamp(measured - 2 * MIN), conclusion: 'cancelled' };
  assert.deepEqual(offline(derive(measured, ciAt(measured), [ended])), [], 'the release build ended two minutes ago');
  // The runner is back: nothing is filed, and the check is clear again.
  const back = derive(measured + 2 * MIN, ciAt(measured + 2 * MIN, { ...stopped, name: 'ubuntu-runner-2', status: 'idle', error: null, containerState: { status: 'running' } }), []);
  assert.deepEqual(offline(back), []);
});

test('the same stop with nothing to explain it is filed as before, at the same severity', () => {
  for (const [why, jobs] of [
    ['the queue could not be read', null],
    ['no release job', []],
    ['the release build ended six minutes ago and the runner is not back', [{ id: npm.id, repo: npm.repo, labels: npm.labels, createdAt: npm.createdAt, completedAt: stamp(measured - 6 * MIN), conclusion: 'success' }]],
    ['a finished job with no end recorded', [{ ...npm, status: 'completed' }]],
    ['it died with a job: the service stops it only between two jobs', [npm, kotlin, { id: 7, repo: 'dashpay/platform', status: 'in_progress', labels: ['self-hosted', 'Linux', 'X64'], runner: 'ubuntu-runner-2', createdAt: stamp(measured - 20 * MIN), startedAt: stamp(measured - 19 * MIN) }]],
    ['a job held for an approval asks for no runner', [{ ...kotlin, status: 'waiting' }]],
    ['a job of another repository', [{ ...npm, repo: 'dashpay/dash' }]],
    ['a job that is no release job', [{ ...npm, labels: ['self-hosted', 'Linux', 'X64'], runner: 'ubuntu-runner-3' }]],
    ['a job made after the measurement', [{ ...npm, createdAt: stamp(measured + MIN) }]],
  ]) assert.deepEqual(offline(derive(measured, ciAt(measured), jobs)), filed, why);
});

test('the stop is explained for five hours and no longer', () => {
  const late = measured + RELEASE_YIELD_LIMIT_MS;
  const at = (ms) => offline(derive(ms, ciAt(ms), [npm, kotlin]));
  assert.deepEqual(at(Date.parse(npm.createdAt) + RELEASE_YIELD_LIMIT_MS - MIN), []);
  assert.deepEqual(at(Date.parse(npm.createdAt) + RELEASE_YIELD_LIMIT_MS + MIN), filed);
  assert.deepEqual(at(late), filed);
  assert.equal(releaseNeed([npm], NaN), null);
});

test('only that runner, on that host, and only when its container has exited', () => {
  const jobs = [npm, kotlin];
  const other = { ...stopped, name: 'dash-ci-runner', container: 'dash-ci-runner' };
  assert.deepEqual(offline(derive(measured, ciAt(measured, other), jobs)), [['ubuntu-runner-1', 'dash-ci-runner', 'warning']], 'another runner of the host');
  assert.deepEqual(offline(derive(measured, ciAt(measured, stopped, 'ubuntu-server-2'), jobs)), [['ubuntu-server-2', 'dash-ci-runner-2', 'warning']], 'the container of that name on another host');
  const deaf = { ...stopped, name: 'ubuntu-runner-2', status: 'offline', error: null, containerState: { status: 'running', restarts: 0 } };
  assert.deepEqual(offline(derive(measured, ciAt(measured, deaf), jobs)), [['ubuntu-runner-1', 'ubuntu-runner-2', 'warning']], 'running, not listening');
  const looping = { ...stopped, containerState: { status: 'restarting', restarts: 7 } };
  assert.deepEqual(offline(derive(measured, ciAt(measured, looping), jobs)), filed, 'restarting');
  const unreadable = { ...stopped, containerState: null };
  assert.deepEqual(offline(derive(measured, ciAt(measured, unreadable), jobs)), filed, 'no container state');
});

test('a case open before the release build stays open through it, and ends when the runner is back', () => {
  const before = measured - 30 * MIN;
  let s = reconcile(null, derive(before, ciAt(before), []), before + 9000);
  const open = () => s.issues.filter((i) => i.code === 'runner_offline').map((i) => i.status);
  assert.deepEqual(open(), ['open']);
  s = reconcile(s, derive(measured, ciAt(measured), [npm, kotlin]), measured + 9000);
  assert.deepEqual(open(), ['open'], 'the stop for the release does not count as recovered');
  const later = measured + 40 * MIN;
  s = reconcile(s, derive(later, ciAt(later, { ...stopped, name: 'dash-ci-runner-2', status: 'idle', error: null, containerState: { status: 'running' } }), []), later + 9000);
  assert.deepEqual(open(), ['resolved']);
});

test('the incident process reads the release jobs from the saved organisation queue', async () => {
  const run = async (queue) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'incidents-yield-'));
    mkdirSync(join(dataDir, 'incidents'));
    mkdirSync(join(dataDir, 'ci'));
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, networks: [] }));
    if (queue !== undefined) writeFileSync(join(dataDir, 'ci', 'org-queue.json'), queue);
    await cycle({ dataDir, ci: { summary: () => ciAt(measured) }, now: measured + 9000 });
    return loadIncidentState(dataDir).issues.filter((i) => i.code === 'runner_offline').map((i) => i.status);
  };
  assert.deepEqual(await run(JSON.stringify({ jobs: { [npm.id]: npm, [kotlin.id]: kotlin }, done: [] })), []);
  assert.deepEqual(await run(JSON.stringify({ jobs: {}, done: [] })), ['open']);
  assert.deepEqual(await run(JSON.stringify({ jobs: {}, done: [{ id: 1, repo: npm.repo, labels: npm.labels, createdAt: npm.createdAt, completedAt: stamp(measured - MIN) }] })), [], 'ended a minute ago');
  assert.deepEqual(await run(JSON.stringify({ jobs: {}, done: [{ id: 1, repo: npm.repo, labels: npm.labels, createdAt: npm.createdAt, completedAt: stamp(measured - 7 * MIN) }] })), ['open'], 'ended seven minutes ago');
  assert.deepEqual(await run(undefined), ['open'], 'no file: filed');
  assert.deepEqual(await run('{ not json'), ['open'], 'unreadable: filed');
  assert.deepEqual(await run(JSON.stringify({ jobs: [npm] })), [], 'a list is read as well');
  assert.deepEqual(await run(JSON.stringify({ jobs: 'x' })), ['open']);
});
