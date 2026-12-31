import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCi, hostKey } from './ci.js';
import { createOrgQueue } from './ci-queue.js';

const T0 = Date.parse('2026-09-29T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const report = (jobs = [], runner = {}) => ({
  v: 1, reporter: '1', python: '3.9.6', at: iso(T0),
  host: { hostname: 'mac', os: 'macOS 26.6.2', arch: 'arm64', cpus: 14, load: [1.5, 1.2, 1], memTotal: 38e9, memUsed: 20e9, uptimeSec: 3600, disks: [{ path: '/', total: 500e9, free: 130e9 }], docker: null },
  runners: [{ key: '/Users/x/actions-runner', name: 'mac-runner-brian', pool: 'platform-repositories', kind: 'native', version: '2.337.0', listening: true, busy: false, job: null, diag: { bytes: 6e9, files: 162880 }, ...runner }],
  jobs,
});
const job = (startMin, durMin, extra = {}) => ({ runner: '/Users/x/actions-runner', runnerName: 'mac-runner-brian', name: 'Swift SDK build', start: iso(T0 - startMin * 60_000), end: iso(T0 - (startMin - durMin) * 60_000), result: 'Succeeded', repo: 'dashpay/platform', runId: 100 + startMin, attempt: 1, workflow: 'Tests', event: 'push', visibility: 'public', ...extra });

test('reporter tokens authenticate; reports are stored, deduplicated and summarised', () => {
  let now = T0;
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => now });
  const { id, token } = ci.addReporter('Brian Mac Studio');
  assert.equal(id, 'brian-mac-studio');
  assert.match(token, /^dcr_brian-mac-studio_/);
  assert.throws(() => ci.addReporter('brian mac studio'), /already exists/);
  assert.equal(ci.authenticate(`Bearer ${token}`), id);
  assert.equal(ci.authenticate(`Bearer ${token}x`), null);
  assert.equal(ci.authenticate(token), null);
  assert.throws(() => ci.ingest(id, { v: 2 }), /v1 report/);

  assert.deepEqual(ci.ingest(id, report([job(120, 30), job(60, 30, { result: 'Failed' }), { name: 'bad' }])), { accepted: 2 });
  ci.ingest(id, report([job(60, 30, { result: 'Failed' })], { busy: true, job: { name: 'Rust tests', start: iso(T0 - 15 * 60_000), repo: 'dashpay/platform', runId: 7 } }));
  const s = ci.summary({ admin: true });
  assert.equal(s.totals.jobs24h, 2);
  assert.equal(s.totals.failed24h, 1);
  const r = s.runners[0];
  assert.equal(r.status, 'busy');
  assert.equal(r.job.name, 'Rust tests');
  assert.equal(r.day.jobs, 3); // the ledger's two finished jobs and the running one
  assert.equal(r.day.busySec, 75 * 60); // two 30-minute jobs + 15 minutes of the running one
  assert.equal(r.hours.length, 48);
  assert.equal(r.hours.at(-1).reported, true);
  assert.equal(s.recent[0].url, 'https://github.com/dashpay/platform/actions/runs/160');
  assert.equal(s.workflows[0].jobs, 2);
  assert.equal(s.daily.length, 14);
  assert.deepEqual([s.daily.at(-1).succeeded, s.daily.at(-1).failed, s.daily.at(-1).runnerHours, s.daily.at(-1).light], [1, 1, 1, 0]);
  assert.equal(s.reporters[0].id, id);
  assert.equal(ci.summary().reporters, undefined);
  // The names alone, for a caller that needs no timings.
  assert.deepEqual(ci.repos(), ['dashpay/platform']);

  now += 4 * 60_000; // no report for four minutes
  assert.equal(ci.summary().runners[0].status, 'offline');
  ci.removeReporter(id);
  assert.equal(ci.authenticate(`Bearer ${token}`), null);
  assert.equal(ci.summary().runners.length, 0);
});

test('GitHub timing adds queue time; queued self-hosted jobs are listed', async () => {
  const now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const calls = [];
  const fetcher = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(T0 / 1000 + 3600) };
    if (url.includes('/attempts/1/jobs')) return Response.json({ jobs: [{ id: 1, name: 'Swift SDK build', status: 'completed', conclusion: 'success', created_at: iso(T0 - 125 * 60_000), started_at: iso(T0 - 120 * 60_000 + 3000), completed_at: iso(T0 - 90 * 60_000), runner_name: 'mac-runner-brian', labels: ['self-hosted', 'macOS', 'ARM64'], html_url: 'https://github.com/dashpay/platform/actions/runs/220/job/1' }] }, { headers });
    if (url.includes('status=in_progress')) return Response.json({ workflow_runs: [{ id: 9, name: 'Tests', created_at: iso(T0 - 10 * 60_000), head_branch: 'v4.2-dev' }] }, { headers });
    if (url.includes('status=queued')) return Response.json({ workflow_runs: [] }, { headers });
    if (url.includes('/runs/9/jobs')) return Response.json({ jobs: [
      { id: 2, name: 'Swift SDK build', status: 'queued', created_at: iso(T0 - 8 * 60_000), labels: ['self-hosted', 'macOS', 'ARM64'], html_url: 'u2' },
      { id: 3, name: 'Lint', status: 'queued', created_at: iso(T0 - 8 * 60_000), labels: ['ubuntu-24.04'], html_url: 'u3' },
      { id: 4, name: 'Build', status: 'in_progress', created_at: iso(T0 - 9 * 60_000), labels: ['self-hosted'], html_url: 'u4' },
    ] }, { headers });
    return new Response('{}', { status: 404, headers });
  };
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' } });
  const { id } = ci.addReporter('brian');
  ci.ingest(id, report([job(120, 30)]));
  await ci.tick();
  assert.ok(calls.every((c) => c.auth === `Basic ${Buffer.from('cid:sec').toString('base64')}`));
  const s = ci.summary();
  assert.equal(s.recent[0].queueSec, 5 * 60 + 3);
  assert.equal(s.recent[0].url, 'https://github.com/dashpay/platform/actions/runs/220/job/1');
  assert.equal(s.totals.queuedNow, 1);
  assert.equal(s.queue.jobs[0].name, 'Swift SDK build');
  // The listing says which repositories it covers in full, and when each run began.
  assert.deepEqual([s.queue.covered, s.queue.windowMs, s.queue.total, s.queue.jobs[0].runCreatedAt], [['dashpay/platform'], 86_400_000, 1, iso(T0 - 10 * 60_000)]);
  // For the producer: every queued job, the one whose labels we do not serve
  // included, and the jobs GitHub recorded as started on our runners.
  const whole = ci.summary({ whole: true });
  assert.deepEqual([whole.queue.queued, whole.startedJobs, s.queue.queued, s.startedJobs], [[2, 3], [1], undefined, undefined]);
  assert.equal(s.workflows[0].medianQueueSec, 303);
  // A completed run is not fetched again.
  const before = calls.filter((c) => c.url.includes('/attempts/')).length;
  await ci.tick();
  assert.equal(calls.filter((c) => c.url.includes('/attempts/')).length, before);
  assert.ok(JSON.parse(readFileSync(join(dataDir, 'ci', 'github.json'), 'utf8')).rate.remaining > 0);
});

test('a queue listing that was cut short or failed does not claim to cover its repository; the producer gets whole lists', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(T0 / 1000 + 3600) };
  const queuedJob = (id) => ({ id, name: `Job ${id}`, status: 'queued', created_at: iso(T0 - 20 * 60_000), labels: ['self-hosted'], html_url: `u${id}` });
  let mode = 'whole';
  const fetcher = async (url) => {
    if (url.includes('/attempts/')) return new Response('{}', { status: 404, headers });
    if (url.includes('status=queued')) {
      assert.match(url, /per_page=100/);
      const run = (n, ageMs) => ({ id: 500 + n, name: 'Tests', created_at: iso(T0 - ageMs), head_branch: 'x' });
      const fresh = Array.from({ length: mode === 'many-runs' ? 30 : mode === 'leftovers' ? 2 : 1 }, (_, n) => run(n, 30 * 60_000));
      // Runs that have sat "queued" for two months: listed, but too old to be followed.
      const old = Array.from({ length: mode === 'leftovers' ? 40 : mode === 'full-page' ? 99 : 0 }, (_, n) => run(100 + n, 60 * 86_400_000));
      const body = { workflow_runs: [...fresh, ...old] };
      if (mode === 'leftovers') body.total_count = 42;
      if (mode === 'more-than-listed') body.total_count = 101;
      return Response.json(body, { headers });
    }
    if (url.includes('status=in_progress')) return mode === 'not-found' ? new Response('{}', { status: 404, headers }) : Response.json({ workflow_runs: [] }, { headers });
    if (url.includes('/jobs')) {
      if (mode === 'error') return new Response('{}', { status: 502, headers });
      if (mode === 'jobs-not-found') return new Response('{}', { status: 404, headers });
      return Response.json({ jobs: Array.from({ length: mode === 'many-jobs' ? 100 : 60 }, (_, n) => queuedJob(Number(url.match(/runs\/(\d+)/)[1]) * 1000 + n)) }, { headers });
    }
    return new Response('{}', { status: 404, headers });
  };
  let now = T0;
  const ci = createCi({ dataDir, clock: () => now, fetcher });
  const { id } = ci.addReporter('brian');
  ci.ingest(id, report(Array.from({ length: 70 }, (_, n) => job(600 - n, 1, { runId: 1000 + n }))));
  await ci.tick();
  // For display: fifty waiting jobs and sixty finished ones. For the producer: all of them.
  assert.deepEqual([ci.summary().queue.jobs.length, ci.summary().queue.total, ci.summary().recent.length], [50, 60, 60]);
  const whole = ci.summary({ admin: true, whole: true });
  assert.deepEqual([whole.queue.jobs.length, whole.queue.total, whole.queue.covered, whole.recent.length], [60, 60, ['dashpay/platform'], 70]);
  assert.equal(ci.publicSummary().queue.covered, undefined);
  assert.equal(whole.queue.queued.length, 60);
  // Forty runs left "queued" for months do not hide a listing that has all 42:
  // the repository is covered, and only its two recent runs are looked into.
  mode = 'leftovers'; now += 3 * 60_000; ci.ingest(id, report());
  await ci.tick();
  assert.deepEqual([ci.summary({ whole: true }).queue.covered, ci.summary({ whole: true }).queue.queued.length], [['dashpay/platform'], 120]);
  // A listing that was cut short (by GitHub's count, or a full page without one),
  // failed or answered "not found" covers nothing.
  for (const cut of ['many-runs', 'more-than-listed', 'full-page', 'many-jobs', 'not-found', 'jobs-not-found', 'error']) {
    mode = cut; now += 3 * 60_000; ci.ingest(id, report());
    await ci.tick();
    assert.deepEqual(ci.summary({ whole: true }).queue.covered, [], cut);
  }
  assert.match(ci.summary({ whole: true }).queue.error, /GitHub 502/);
  // Only jobs that finished within the last day reach the producer.
  now += 23 * 3600_000; ci.ingest(id, report());
  assert.equal(ci.summary({ whole: true }).recent.length, 0);
});

// ---- failed jobs of a run its pull request has left behind -----------------
// dashpay/platform's "Select compatible runner image" as a pool runner reports it when it refuses a
// run ("This PR run has been superseded"), and as GitHub lists it: GitHub's clock is two seconds
// behind the runner's here, and the step that fails begins 25 seconds into the job, three before its end.
const SHA_A = 'a'.repeat(40), SHA_B = 'b'.repeat(40), SHA_C = 'c'.repeat(40);
const selector = (runId, pull, end, extra = {}) => ({ runner: `/runner/${runId}`, runnerName: `r730vm-light-${String(runId).padStart(6, '0')}`, name: 'Rust workspace tests / Select compatible runner image',
  start: iso(end - 30_000), end: iso(end), result: 'Failed', repo: 'dashpay/platform', runId, attempt: 1, workflow: 'Tests', event: 'pull_request', headRef: `feat/${pull}`, ref: `refs/pull/${pull}/merge`, visibility: 'public', pool: 'light', ...extra });
const refusedAt = (j) => Date.parse(j.end) - 3000, startedAt = (j) => Date.parse(j.start) + 2000;
const listedJob = (j, { steps = true, ...extra } = {}) => {
  const started = startedAt(j), step = (name, from, to, conclusion = 'success') => ({ name, status: 'completed', conclusion, started_at: iso(started + from * 1000), completed_at: iso(started + to * 1000) });
  return { id: j.runId * 10 + (j.name.includes('wallet') ? 1 : 0), name: j.name, status: 'completed', conclusion: 'failure', head_sha: SHA_A, created_at: iso(started - 60_000), started_at: iso(started), completed_at: j.end,
    runner_name: j.runnerName, labels: ['dash-x64-light'], html_url: `https://github.com/${j.repo}/actions/runs/${j.runId}/job/${j.runId * 10}`,
    steps: steps ? [step('Set up job', 1, 2), step('Run actions/checkout@v4', 2, 25), step('Select provisioned pool or exact PR candidate', 25, 26, 'failure'), step('Complete job', 26, 26)] : [], ...extra };
};
// `repo: null`: the fork the pull request came from was deleted.
const pullRequest = (number, { closed = null, merged = false, sha = SHA_A, ref = `feat/${number}`, repo = 'dashpay/platform' } = {}) => ({ number, state: closed ? 'closed' : 'open', closed_at: closed ? iso(closed) : null, merged_at: closed && merged ? iso(closed) : null,
  head: { sha, ref, repo: repo && { full_name: repo } } });
const push = (at, before, after) => ({ before, after, timestamp: iso(at), activity_type: 'push' });
// The error annotations of a failed job, as GitHub has them for the selector: the sentence on one line of the
// step's log and, on the next, what the runner says of every command that failed.
const note = (message, start_line, annotation_level = 'failure') => ({ path: '.github', start_line, end_line: start_line, annotation_level, title: '', message });
const EXIT = note('Process completed with exit code 1.', 12), SAID = note('This PR run has been superseded', 11);
// GitHub as the console asks it: the jobs of a run's attempt, the attempt itself (it began twenty minutes before its
// first listed job ended, unless `began` says when), a pull request, the pushes to a branch, a job's annotations
// (`said`, or the exit code alone, unless `notes` has the job). `down`: every answer is that status. `fail`: no
// answer at all: 'reject' as when the connection fails, 'hang' until the request's own signal gives up.
function githubOf(world) {
  const calls = [];
  const fetcher = async (url, opts) => {
    const path = url.replace('https://api.github.com', '');
    calls.push(path);
    if (world.fail === 'reject') throw new TypeError('fetch failed');
    // (The signal's own timer does not keep a process alive, as a socket would: this one does, for the test.)
    if (world.fail === 'hang') return new Promise((resolve, reject) => { const alive = setTimeout(() => {}, 60_000); opts.signal.addEventListener('abort', () => { clearTimeout(alive); reject(opts.signal.reason); }); });
    const headers = { 'x-ratelimit-remaining': String(world.remaining ?? 4999), 'x-ratelimit-reset': String(world.reset ?? T0 / 1000 + 3600) };
    if (world.down) return new Response('{}', { status: world.down, headers });
    const run = /^\/repos\/dashpay\/platform\/actions\/runs\/(\d+)\/attempts\/\d+\/jobs\?/.exec(path), attempt = /^\/repos\/dashpay\/platform\/actions\/runs\/(\d+)\/attempts\/\d+$/.exec(path), pull = /^\/repos\/dashpay\/platform\/pulls\/(\d+)$/.exec(path);
    const pushes = /^\/repos\/([^/]+\/[^/]+)\/activity\?ref=([^&]+)&per_page=100$/.exec(path), notes = /^\/repos\/dashpay\/platform\/check-runs\/(\d+)\/annotations\?per_page=100$/.exec(path);
    if (run && world.runs?.[run[1]]) return Response.json({ jobs: world.runs[run[1]] }, { headers });
    if (attempt && world.runs?.[attempt[1]]) {
      const began = world.began?.[attempt[1]] ?? Date.parse(world.runs[attempt[1]][0].completed_at) - 20 * 60_000;
      // `unknownStart`: an answer that does not say when this attempt began, only when the run was made.
      return Response.json({ id: Number(attempt[1]), event: 'pull_request', head_sha: SHA_A, created_at: iso(world.first?.[attempt[1]] ?? began), ...(world.unknownStart?.includes(Number(attempt[1])) ? {} : { run_started_at: iso(began) }) }, { headers });
    }
    if (pull && world.pulls?.[pull[1]]) return Response.json(world.pulls[pull[1]], { headers });
    const branch = pushes && `${pushes[1]} ${decodeURIComponent(pushes[2]).replace(/^refs\/heads\//, '')}`;
    if (branch && world.pushes?.[branch]) return Response.json(world.pushes[branch], { headers });
    if (notes) return Response.json(world.notes?.[notes[1]] ?? world.said ?? [EXIT], { headers });
    if (path.includes('/actions/runs?status=')) return Response.json({ workflow_runs: [] }, { headers });
    return new Response('{}', { status: 404, headers });
  };
  return { calls, fetcher };
}
const told = (ci, j) => { const r = ci.summary({ whole: true }).recent.find((x) => x.runId === j.runId && x.name === j.name); return r.superseded ? r.superseded.how : r.supersededCheck || 'fault'; };
// What these questions cost: every request but the queue poll's listings.
const questions = (calls) => calls.filter((p) => !p.includes('/actions/runs?status='));
const answersIn = (dataDir) => JSON.parse(readFileSync(join(dataDir, 'ci', 'github.json'), 'utf8')).superseded;

test('a failed job is superseded when its pull request was closed or pushed to before the job started, or, by the job\'s own word, before its failing step', async () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const end = (n) => T0 - 60_000 - n * 5000, at = (n) => refusedAt(selector(n, 0, end(n)));
  const wallet = { name: 'Rust wallet tests / Select compatible runner image', runnerName: 'r730vm-light-00001w' };
  const jobs = {
    // The pull request had moved on before the job started: superseded, whatever the job says.
    1: selector(1, 11, end(1)), '1w': selector(1, 11, end(1), wallet), // merged five minutes before, both legs of the run
    4: selector(4, 14, end(4)), // closed without a merge
    6: selector(6, 16, end(6)), // open, pushed to a quarter of an hour before
    8: selector(8, 18, end(8)), // from a fork, pushed to twice: before and after
    28: selector(28, 38, end(28)), // merged five minutes before, and the fork it came from deleted since
    // It moved on while the job was running, before the step that failed: superseded when the job says so itself,
    // which is the sentence as an error and nothing but errors between it and the exit.
    2: selector(2, 12, end(2)), // merged while the job was checking out, ten seconds before the step: the job says so
    24: selector(24, 34, end(24)), // pushed to in those ten seconds: the job says so, and a second line under it
    23: selector(23, 33, end(23)), // merged in those ten seconds, and the job failed over something else
    26: selector(26, 36, end(26)), // merged in those ten seconds; the sentence was printed early, and the job went on and failed later
    // Not superseded, although the job says so: the pull request had not moved on when the step began.
    3: selector(3, 13, end(3)), // merged a second after the step began
    7: selector(7, 17, end(7)), // pushed to half a minute after
    11: selector(11, 21, end(11)), // closed in the very second the step began
    // Not superseded: the pull request still stands for the run, or nothing shows that it left it behind.
    5: selector(5, 15, end(5)), // open, and still at the run's commit
    9: selector(9, 19, end(9)), // pushed away from the commit and back to it before, and on after
    10: selector(10, 20, end(10)), // no step failed (the runner was lost), and the merge came after the job had started
    18: selector(18, 28, end(18)), // at another commit now, and no push GitHub lists took it off the run's
    22: selector(22, 32, end(22)), // pushed off the commit before the run began, and not since
    27: selector(27, 37, end(27)), // at another commit now, in a fork that was deleted: its pushes cannot be asked for
    // Not superseded: what began when the pull request had already moved on runs on purpose.
    20: selector(20, 30, end(20)), // a run that the closing itself started (`types: [closed]`), twenty seconds after it
    21: selector(21, 31, end(21)), // begun in the very second the pull request was merged
    25: selector(25, 35, end(25), { attempt: 2 }), // a second attempt somebody started after the merge, of a run made two hours before
    29: selector(29, 39, end(29)), // merged five minutes before, and GitHub does not say when this attempt began
    // Never asked about: not a pull request's run (whatever its ref), not a public repository (or not said to be), not failed, too old.
    12: selector(12, 22, end(12), { event: 'push', headRef: null, ref: 'refs/heads/v5.2-dev' }), 13: selector(13, 23, end(13), { visibility: 'private' }), 14: selector(14, 24, end(14), { result: 'Succeeded' }),
    15: selector(15, 25, end(15), { event: 'pull_request_target', ref: 'refs/heads/v5.2-dev' }), 16: selector(16, 26, end(16), { visibility: undefined }), 17: selector(17, 27, T0 - 25 * 3600_000),
    19: selector(19, 29, end(19), { event: 'pull_request_review' }),
  };
  const world = {
    runs: Object.fromEntries([...new Set(Object.values(jobs).map((j) => j.runId))].map((id) => [id, Object.values(jobs).filter((j) => j.runId === id).map((j) => listedJob(j, id === 10 ? { steps: false } : {}))])),
    pulls: { 11: pullRequest(11, { closed: at(1) - 5 * 60_000, merged: true }), 12: pullRequest(12, { closed: at(2) - 10_000, merged: true }), 13: pullRequest(13, { closed: at(3) + 1000, merged: true }),
      14: pullRequest(14, { closed: at(4) - 60_000 }), 15: pullRequest(15), 16: pullRequest(16, { sha: SHA_B }), 17: pullRequest(17, { sha: SHA_B }),
      18: pullRequest(18, { sha: SHA_C, ref: 'fix/a+b#1', repo: 'someone/platform' }), 19: pullRequest(19, { sha: SHA_B }), 20: pullRequest(20, { closed: at(10) - 10_000, merged: true }), 21: pullRequest(21, { closed: at(11) }),
      28: pullRequest(28, { sha: SHA_B }), 30: pullRequest(30, { closed: at(20) - 60_000, merged: true }), 31: pullRequest(31, { closed: at(21) - 60_000, merged: true }), 32: pullRequest(32, { sha: SHA_B }),
      33: pullRequest(33, { closed: at(23) - 10_000, merged: true }), 34: pullRequest(34, { sha: SHA_B }), 35: pullRequest(35, { closed: at(25) - 60_000, merged: true }),
      36: pullRequest(36, { closed: at(26) - 10_000, merged: true }), 37: pullRequest(37, { sha: SHA_B, repo: null }), 38: pullRequest(38, { closed: at(28) - 5 * 60_000, merged: true, repo: null }),
      39: pullRequest(39, { closed: at(29) - 5 * 60_000, merged: true }),
      ...Object.fromEntries([22, 23, 24, 25, 26, 27, 29].map((n) => [n, pullRequest(n, { closed: T0 - 30 * 3600_000, merged: true })])) },
    pushes: { 'dashpay/platform feat/16': [push(at(6) - 15 * 60_000, SHA_A, SHA_B)], 'dashpay/platform feat/17': [push(at(7) + 30_000, SHA_A, SHA_B)],
      'someone/platform fix/a+b#1': [push(at(8) + 60_000, SHA_B, SHA_C), push(at(8) - 60_000, SHA_A, SHA_B)],
      'dashpay/platform feat/19': [push(at(9) + 60_000, SHA_A, SHA_B), push(at(9) - 60_000, SHA_B, SHA_A), push(at(9) - 120_000, SHA_A, SHA_B)],
      'dashpay/platform feat/28': [push(at(18) - 60_000, SHA_C, SHA_B)], 'dashpay/platform feat/32': [push(at(22) - 10 * 60_000, SHA_A, SHA_B)], 'dashpay/platform feat/34': [push(at(24) - 10_000, SHA_A, SHA_B)] },
    began: { 20: at(20) - 40_000, 21: at(21) - 60_000, 22: at(22) - 5 * 60_000, 25: at(25) - 40_000 }, first: { 25: at(25) - 2 * 3600_000 }, unknownStart: [29],
    // By the job's id (ten times its run's). 240: as the Kotlin SDK workflow has it, a second error line between the
    // sentence and the exit. 230: the sentence as a warning, and one that only begins like it. 260: the sentence on
    // line 4 of some step's log, another error under it, and the exit on line 12 after output that was no error.
    notes: { 20: [EXIT, SAID], 240: [note('Node.js 20 is deprecated.', 3, 'warning'), note('Process completed with exit code 1.', 15), note('If this pull request changes .github/runner-requirements.json, re-run the failed jobs', 14), note('This PR run has been superseded', 13)],
      30: [EXIT, SAID], 70: [EXIT, SAID], 110: [EXIT, SAID],
      230: [EXIT, { ...SAID, annotation_level: 'warning' }, { ...SAID, message: 'This PR run has been superseded by a newer one' }], 260: [EXIT, note('cargo: no such subcommand', 5), note('This PR run has been superseded', 4)] },
  };
  const { calls, fetcher } = githubOf(world);
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' } });
  const { id } = ci.addReporter('pool');
  ci.ingest(id, report(Object.values(jobs)));
  const answers = (from = ci) => Object.fromEntries(Object.entries(jobs).filter(([k]) => k !== '17').map(([k, j]) => { const r = from.summary({ whole: true }).recent.find((x) => x.runId === j.runId && x.name === j.name); return [k, r.superseded || r.supersededCheck || null]; }));
  const asked = (what) => [...new Set(calls.filter((p) => p.includes(what)))].sort();
  const kept = () => answersIn(dataDir);

  // Twenty requests a round: the twenty-two runs take a few.
  for (let n = 0; n < 8; n++) { await ci.tick(); now += 60_000; }
  const merged = (n, ms) => ({ how: 'merged', pull: n, since: iso(ms) });
  assert.deepEqual(answers(), { 1: merged(11, at(1) - 5 * 60_000), '1w': merged(11, at(1) - 5 * 60_000), 4: { how: 'closed', pull: 14, since: iso(at(4) - 60_000) },
    6: { how: 'pushed', pull: 16, since: iso(at(6) - 15 * 60_000) }, 8: { how: 'pushed', pull: 18, since: iso(at(8) - 60_000) }, 28: merged(38, at(28) - 5 * 60_000),
    2: merged(12, at(2) - 10_000), 24: { how: 'pushed', pull: 34, since: iso(at(24) - 10_000) }, 23: null, 26: null,
    3: null, 7: null, 11: null, 5: null, 9: null, 10: null, 18: null, 22: null, 27: null, 20: null, 21: null, 25: null, 29: null, 12: null, 13: null, 14: null, 15: null, 16: null, 19: null });
  // The pull request is asked for, for every candidate and for no other job.
  assert.deepEqual(asked('/pulls/'), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 28, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39].map((n) => `/repos/dashpay/platform/pulls/${n}`));
  // When the attempt began is asked only where the pull request was closed by then or has another head now,
  const numbers = (pattern) => [...new Set(calls.map((p) => pattern.exec(p)?.[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
  assert.deepEqual(numbers(/\/actions\/runs\/(\d+)\/attempts\/\d+$/), [1, 2, 4, 6, 7, 8, 9, 18, 20, 21, 22, 23, 24, 25, 26, 28, 29]);
  assert.ok(calls.includes('/repos/dashpay/platform/actions/runs/25/attempts/2'), 'of the attempt the job belongs to');
  // the pushes only where it has another head now, and of the repository the branch is in,
  assert.deepEqual(asked('/activity?'), ['/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F16&per_page=100', '/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F17&per_page=100',
    '/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F19&per_page=100', '/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F28&per_page=100',
    '/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F32&per_page=100', '/repos/dashpay/platform/activity?ref=refs%2Fheads%2Ffeat%2F34&per_page=100',
    '/repos/someone/platform/activity?ref=refs%2Fheads%2Ffix%2Fa%2Bb%231&per_page=100']);
  // and what the job says only of a job that was running when the pull request moved on.
  assert.deepEqual(numbers(/\/check-runs\/(\d+)\/annotations/), [20, 230, 240, 260]);
  // Every answer is kept, whichever it was: nothing is asked a second time.
  const before = questions(calls).length;
  for (let n = 0; n < 3; n++) { now += 60_000; await ci.tick(); }
  assert.equal(questions(calls).length, before);
  assert.deepEqual([Object.keys(kept()).length, Object.values(kept()).every((e) => e.done && !e.error)], [23, true]);
  // The sidecar is another process: it reads the answers from the file.
  assert.deepEqual(answers(createCi({ dataDir, clock: () => now })), answers());
  // A member sees it on the CI page; signed out, the list says nothing of it.
  assert.equal(ci.summary().recent.find((j) => j.runId === 2).superseded.how, 'merged');
  assert.ok(ci.publicSummary().recent.every((j) => !('superseded' in j) && !('supersededCheck' in j)));
  // A superseded failure is still a failure in the page's counts: only the case goes.
  assert.equal(ci.summary().workflows.find((w) => w.workflow === 'Tests').failed, 29);
  // Answers go with their jobs: two days on, the file holds none.
  now += 49 * 3600_000;
  await ci.tick();
  assert.deepEqual(kept(), {});
  // An answer damaged in the file is dropped. It stops neither the round nor the queue poll that follows it.
  writeFileSync(join(dataDir, 'ci', 'github.json'), JSON.stringify({ runs: {}, queue: null, rate: null, superseded: { damaged: null, text: 'merged' } }));
  const restarted = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' } });
  await restarted.tick();
  assert.deepEqual([kept(), restarted.summary().queue.at], [{}, new Date(now).toISOString()]);
});

test('a failed job takes the answer of its own record only: on a runner that is kept the name tells two jobs of a run apart, and where two records fit it takes none', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  // ubuntu-server-2 is kept from job to job, and its clock is 35 seconds ahead of GitHub's.
  const S = T0 - 10 * 60_000, AHEAD = 35_000, then = (n) => S - n * 10 * 60_000;
  const ledger = (runId, pull, name, githubStart, extra = {}) => ({ runner: '/home/runner/actions-runner', runnerName: 'ubuntu-server-2', name, start: iso(githubStart + AHEAD), end: iso(githubStart + 50_000 + AHEAD), result: 'Failed',
    repo: 'dashpay/platform', runId, attempt: 1, workflow: 'Tests', event: 'pull_request', headRef: `feat/${pull}`, ref: `refs/pull/${pull}/merge`, visibility: 'public', ...extra });
  // GitHub's record of a job that started then and failed in a step ten seconds later.
  const record = (id, name, githubStart, extra = {}) => ({ id, name, status: 'completed', conclusion: 'failure', head_sha: SHA_A, created_at: iso(githubStart - 5000), started_at: iso(githubStart), completed_at: iso(githubStart + 50_000),
    runner_name: 'ubuntu-server-2', labels: ['self-hosted'], steps: [{ name: 'Run the tests', conclusion: 'failure', started_at: iso(githubStart + 10_000), completed_at: iso(githubStart + 50_000) }], ...extra });
  const jobs = {
    // Run 1: "Lint" fails for a reason of its own, the pull request is merged forty seconds after it started, and
    // "Build" starts a minute after it and fails too. By the clocks alone "Build"'s record is the nearer one to "Lint".
    lint: ledger(1, 41, 'Lint', S), build: ledger(1, 41, 'Build', S + 60_000),
    // The rest were merged an hour before, and would be superseded if their record could be told.
    // (One after the other, ten minutes apart: the runner takes one job at a time.)
    twice: ledger(2, 42, 'Build', then(2) + 30_000), // GitHub lists two failed jobs called "Build" on that runner, a minute apart
    cancelled: ledger(3, 43, 'Build', then(3)), // GitHub calls it cancelled, the runner failed
    renamed: ledger(4, 44, 'Build', then(4)), // GitHub lists no job of that name
    elsewhere: ledger(5, 45, 'Build', then(5)), // GitHub's job of that name ran on another runner
    late: ledger(6, 46, 'Build', then(6) + 4 * 60_000), // GitHub's job of that name started four minutes earlier
    alone: ledger(7, 47, 'Build', then(7)), // one record, its own
  };
  const world = {
    runs: { 1: [record(11, 'Lint', S), record(12, 'Build', S + 60_000)], 2: [record(21, 'Build', then(2)), record(22, 'Build', then(2) + 60_000)], 3: [record(31, 'Build', then(3), { conclusion: 'cancelled' })],
      4: [record(41, 'Build (linux)', then(4))], 5: [record(51, 'Build', then(5), { runner_name: 'ubuntu-runner-1' })], 6: [record(61, 'Build', then(6))], 7: [record(71, 'Build', then(7))] },
    pulls: { 41: pullRequest(41, { closed: S + 40_000, merged: true }), ...Object.fromEntries([42, 43, 44, 45, 46, 47].map((n) => [n, pullRequest(n, { closed: S - 3 * 3600_000, merged: true })])) },
    began: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [n, S - 4 * 3600_000])),
  };
  const { calls, fetcher } = githubOf(world);
  const ci = createCi({ dataDir, clock: () => T0, fetcher, github: { id: 'cid', secret: 'sec' } });
  const { id } = ci.addReporter('ubuntu-server-2');
  ci.ingest(id, report(Object.values(jobs)));
  await ci.tick();
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([k, j]) => [k, told(ci, j)])),
    { lint: 'fault', build: 'merged', twice: 'fault', cancelled: 'fault', renamed: 'fault', elsewhere: 'fault', late: 'fault', alone: 'merged' });
  // Each is an answer: none of them is asked about again, and none waits.
  assert.ok(Object.values(answersIn(dataDir)).every((e) => e.done && !e.error));
  // Where the record cannot be told, the pull request is not even asked for.
  assert.deepEqual([...new Set(calls.filter((p) => p.includes('/pulls/')))].sort(), ['/repos/dashpay/platform/pulls/41', '/repos/dashpay/platform/pulls/47']);
});

test('a failed job of a pull request waits for GitHub\'s answer for a few minutes, and no failure waits while GitHub cannot be asked', async () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const world = { runs: {}, pulls: {} };
  const { calls, fetcher } = githubOf(world);
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' } });
  const sidecar = () => createCi({ dataDir, clock: () => now });
  const { id } = ci.addReporter('pool');
  // A selector job that ended ten seconds ago; its pull request was merged a minute before it refused. GitHub lists it as failed.
  const fails = (n, listed = {}) => { const j = selector(n, 10 + n, now - 10_000); world.pulls[10 + n] = pullRequest(10 + n, { closed: refusedAt(j) - 60_000, merged: true }); world.runs[n] = [listedJob(j, listed)]; ci.ingest(id, report([j])); return j; };
  const minute = async () => { now += 60_000; await ci.tick(); };
  const kept = (j) => Object.entries(answersIn(dataDir)).find(([k]) => k.startsWith(`dashpay/platform#${j.runId}#`))?.[1];

  // Before this process has asked GitHub anything (it has just started), nothing waits.
  const first = fails(1, { status: 'in_progress', conclusion: null });
  assert.equal(told(ci, first), 'fault');
  // GitHub still lists the job as running: asked again, and until then it is neither a fault nor superseded.
  await ci.tick();
  assert.deepEqual([told(ci, first), told(sidecar(), first)], ['pending', 'pending']);
  world.runs[1] = [listedJob(first)];
  await minute();
  assert.deepEqual([told(ci, first), told(sidecar(), first)], ['merged', 'merged']);

  // A job GitHub goes on listing as running waits five minutes from its end, and is a fault from then on.
  // It is asked about eight times in all, after one more minute each time.
  const lost = fails(2, { status: 'in_progress', conclusion: null });
  assert.equal(told(sidecar(), lost), 'pending', 'the last round of questions went through a moment ago');
  for (let n = 0; n < 4; n++) { await minute(); assert.equal(told(sidecar(), lost), 'pending', `minute ${n + 1}`); }
  await minute();
  assert.equal(told(sidecar(), lost), 'fault');
  for (let n = 0; n < 40; n++) await minute();
  assert.deepEqual([kept(lost).tries, kept(lost).done, told(ci, lost)], [8, true, 'fault']);
  const last = kept(lost).at;
  for (let n = 0; n < 10; n++) await minute();
  assert.equal(kept(lost).at, last);

  // GitHub answers 502: a fault at once, in this process and in the sidecar, and asked again.
  const outage = fails(3);
  assert.equal(told(sidecar(), outage), 'pending');
  world.down = 502;
  await ci.tick();
  assert.deepEqual([told(ci, outage), told(sidecar(), outage), kept(outage).tries], ['fault', 'fault', 1]);
  assert.match(kept(outage).error, /GitHub 502/);
  await minute(); await minute();
  assert.equal(kept(outage).tries, 3);
  // GitHub is back, and the question waits two minutes for its fourth try. While the error is that fresh no
  // other failure waits either: one that comes in is a fault until its own answer is there.
  world.down = null;
  await minute();
  assert.deepEqual([kept(outage).tries, told(sidecar(), outage)], [3, 'fault']);
  const meanwhile = fails(6);
  assert.deepEqual([told(ci, meanwhile), told(sidecar(), meanwhile)], ['fault', 'fault']);
  await minute();
  assert.deepEqual([told(sidecar(), outage), told(sidecar(), meanwhile)], ['merged', 'merged']);

  // Fewer than a thousand requests are left this hour: the pull request is not asked for, the job is a fault,
  // and that round is not counted as a try. Nor does the next failure wait, whose turn does not even come.
  const limited = fails(4), from = calls.length;
  Object.assign(world, { remaining: 900, reset: now / 1000 + 3600 });
  await ci.tick();
  assert.deepEqual([told(sidecar(), limited), kept(limited).tries, calls.some((p) => p.endsWith('/pulls/14'))], ['fault', 0, false]);
  assert.match(kept(limited).error, /rate limit/);
  const behind = fails(5);
  assert.equal(told(sidecar(), behind), 'fault');
  await minute();
  assert.deepEqual([told(sidecar(), behind), told(sidecar(), limited), kept(limited).tries], ['fault', 'fault', 0]);
  // The job timings and the queue poll are not stopped by it: they go on until 200 are left.
  await minute();
  assert.ok(calls.slice(from).some((p) => p.includes('/actions/runs?status=queued')) && calls.slice(from).some((p) => p.includes('/runs/5/attempts/1/jobs')));
  assert.equal(calls.slice(from).filter((p) => p.includes('/pulls/')).length, 0);
  // When the hour is over, both are asked.
  world.remaining = 4999; now += 3600_000;
  await ci.tick();
  assert.deepEqual([told(sidecar(), limited), told(sidecar(), behind)], ['merged', 'merged']);
  // Eleven minutes without a round (this process is busy, or gone): a new failure does not wait for one.
  now += 11 * 60_000;
  const unasked = fails(7);
  assert.equal(told(sidecar(), unasked), 'fault');
  await ci.tick();
  assert.equal(told(sidecar(), unasked), 'merged');
});

test('an unanswered question keeps failures from waiting for minutes, not for days: once its job has left the day it is over, and the log says when failures stop and start to wait', async () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-')), logged = [];
  const world = { runs: {}, pulls: {} };
  const { calls, fetcher } = githubOf(world);
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' }, log: (...a) => logged.push(a.join(' ')) });
  const sidecar = () => createCi({ dataDir, clock: () => now });
  const { id } = ci.addReporter('pool');
  const fails = (n) => { const j = selector(n, 10 + n, now - 10_000); world.pulls[10 + n] = pullRequest(10 + n, { closed: refusedAt(j) - 60_000, merged: true }); world.runs[n] = [listedJob(j)]; ci.ingest(id, report([j])); return j; };
  const kept = (j) => Object.entries(answersIn(dataDir)).find(([k]) => k.startsWith(`dashpay/platform#${j.runId}#`))?.[1];

  // The first round goes through: from now on failures wait, and the log says so once.
  await ci.tick();
  now += 60_000; await ci.tick();
  assert.deepEqual(logged, ['ci superseded: GitHub answers; a failed job of a pull request waits for its answer, five minutes at most']);
  // GitHub fails on a question: nothing waits, and the log says why.
  const unanswered = fails(1);
  world.down = 502;
  now += 60_000; await ci.tick();
  assert.deepEqual([kept(unanswered).tries, kept(unanswered).done, logged.length], [1, false, 2]);
  assert.match(logged[1], /^ci superseded: GitHub was not asked or did not answer \(GitHub 502 for \/repos\/dashpay\/platform\/actions\/runs\/1\/attempts\/1\/jobs\); failed jobs of pull requests are filed without waiting$/);
  assert.equal(told(sidecar(), fails(2)), 'fault');
  // Nothing more is heard of GitHub for a day (this process was down), and the job has left the day the
  // producer looks at. Its question is over: marked done, never asked again, and it stops nobody from waiting.
  now += 25 * 3600_000;
  world.down = null;
  const lastAsked = kept(unanswered).at;
  await ci.tick();
  assert.deepEqual([kept(unanswered).done, kept(unanswered).tries, kept(unanswered).at, calls.some((p) => p.endsWith('/pulls/11'))], [true, 1, lastAsked, false]);
  assert.match(kept(unanswered).error, /GitHub 502/);
  assert.deepEqual([logged.length, logged[2]], [3, logged[0]]);
  const next = fails(3);
  assert.deepEqual([told(ci, next), told(sidecar(), next)], ['pending', 'pending']);
  now += 60_000; await ci.tick();
  assert.equal(told(sidecar(), next), 'merged');
  // Two days after it was last asked for, the entry is gone.
  now += 23 * 3600_000; await ci.tick();
  assert.equal(kept(unanswered), undefined);
  assert.equal(logged.length, 3, 'nothing is logged while nothing changes');
});

test('a request to GitHub that hangs, or that the network refuses, is an unanswered question like any other, and a round ends at the third', async () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const world = { runs: {}, pulls: {} };
  const { fetcher } = githubOf(world);
  // A request gives up after 40 ms here, a quarter of a minute in production.
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' }, timeoutMs: 40 });
  const sidecar = () => createCi({ dataDir, clock: () => now });
  const { id } = ci.addReporter('pool');
  await ci.tick();
  // Five jobs of five runs fail, the first the newest.
  const jobs = [1, 2, 3, 4, 5].map((n) => { const j = selector(n, 10 + n, now - 10_000 - n * 1000); world.pulls[10 + n] = pullRequest(10 + n, { closed: refusedAt(j) - 60_000, merged: true }); world.runs[n] = [listedJob(j)]; return j; });
  ci.ingest(id, report(jobs));
  const state = () => jobs.map((j) => told(sidecar(), j));
  const errors = () => jobs.map((j) => Object.entries(answersIn(dataDir)).find(([k]) => k.startsWith(`dashpay/platform#${j.runId}#`))?.[1]?.error || null);
  assert.deepEqual(state(), Array(5).fill('pending'));
  // GitHub takes the request and never answers.
  world.fail = 'hang';
  const began = Date.now();
  await ci.tick();
  assert.ok(Date.now() - began < 5000, 'no request waits longer than its timeout');
  assert.deepEqual(state(), Array(5).fill('fault'));
  assert.deepEqual(errors().map((e) => (e ? /timeout/i.test(e) : e)), [true, true, true, null, null]);
  // The connection is refused.
  world.fail = 'reject';
  now += 60_000; await ci.tick();
  assert.deepEqual(state(), Array(5).fill('fault'));
  assert.deepEqual(errors().map((e) => (e ? /fetch failed/.test(e) : e)), [true, true, true, null, null]);
  // GitHub answers again: the three that failed are asked first, and the others with them.
  world.fail = null;
  now += 60_000; await ci.tick();
  assert.deepEqual(state(), Array(5).fill('merged'));
});

test('many failed jobs at once cost twenty requests a round, and one listing of a run serves the questions and the timings of a tick', async () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  // Fifty legs of one run fail at the same moment; the pull request was merged while they ran, ten seconds before
  // each one's failing step, and each says so. That takes a request for each job's annotations.
  const jobs = Array.from({ length: 50 }, (_, n) => selector(9, 59, T0 - 10_000, { name: `leg ${n} / Select compatible runner image`, runnerName: `r730vm-light-${String(n).padStart(6, '0')}` }));
  const world = { runs: { 9: jobs.map((j, n) => listedJob(j, { id: 9000 + n })) }, pulls: { 59: pullRequest(59, { closed: refusedAt(jobs[0]) - 10_000, merged: true }) }, said: [EXIT, SAID] };
  const { calls, fetcher } = githubOf(world);
  const ci = createCi({ dataDir, clock: () => now, fetcher, github: { id: 'cid', secret: 'sec' } });
  const { id } = ci.addReporter('pool');
  await ci.tick();
  ci.ingest(id, report(jobs));
  const count = (what) => jobs.filter((j) => told(ci, j) === what).length;
  const rounds = [];
  for (let n = 0; n < 3; n++) {
    now += 60_000;
    const from = calls.length;
    await ci.tick();
    const asked = questions(calls.slice(from));
    rounds.push([asked.length, asked.filter((p) => p.includes('/attempts/1/jobs')).length, count('merged'), count('pending')]);
  }
  // The listing, the pull request, the attempt and seventeen jobs' annotations; then the same three and seventeen more.
  // The timings of the first tick take the listing the questions fetched. Nobody is filed while the rest waits its turn.
  assert.deepEqual(rounds, [[20, 1, 17, 33], [20, 1, 34, 16], [19, 1, 50, 0]]);
  assert.equal(ci.summary().github.enriched, 1, 'and the timings were read');
});

test('before sign-in: statistics without names, hosts, branches, links or private repositories', () => {
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => T0 });
  const { id } = ci.addReporter('mac-runner-brian');
  ci.ingest(id, report([
    job(120, 30, { headRef: 'claude/strange-elbakyan', ref: 'refs/pull/5/merge' }),
    job(60, 20, { repo: 'dashpay/secret-infra', visibility: 'private', workflow: 'Deploy prod', name: 'ship it' }),
  ], { busy: true, job: { name: 'Rust tests', start: iso(T0 - 15 * 60_000), repo: 'dashpay/platform', runId: 7, workflow: 'Tests', headRef: 'feat/x', visibility: 'public' } }));
  const p = ci.publicSummary();
  const text = JSON.stringify(p);
  for (const leak of ['brian', 'mac-runner', '/Users/', 'actions-runner', 'claude/strange', 'refs/pull', 'secret-infra', 'Deploy prod', 'ship it', 'github.com', 'feat/x', 'platform-repositories'])
    assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.equal(p.public, true);
  assert.equal(p.hosts[0].label, 'macOS host 1');
  assert.equal(p.hosts[0].hostname, undefined);
  assert.equal(p.runners[0].name, 'macOS host 1 runner');
  assert.equal(p.runners[0].job.repo, 'dashpay/platform');
  assert.deepEqual(p.recent.map((j) => j.repo).sort(), ['dashpay/platform', 'private repository']);
  assert.equal(p.recent[0].runnerName, 'macOS host 1 runner');
  assert.equal(p.totals.jobs24h, 2);
  assert.equal(p.reporters, undefined);
});

test('dash-ci-pool hosts: pools count as capacity, single-use runner jobs are timed and anonymised', async () => {
  const pool = { name: 'light', controller: 'r730', backend: 'proxmox-lxc', labels: ['self-hosted', 'Linux', 'X64', 'dash-x64-light'], size: 4, idle: 2, busy: 1, starting: 1, draining: false, at: iso(T0),
    instances: [{ name: 'r730-light-aaaaaa', state: 'busy', since: iso(T0 - 60_000) }, { name: 'r730-light-bbbbbb', state: 'idle', since: iso(T0 - 600_000) }, { name: 'x', state: 'weird' }] };
  const poolJob = (startMin, runner, extra = {}) => job(startMin, 0.5, { runner, runnerName: runner, pool: 'light', repo: 'dashpay/dash', runId: 500 + startMin, workflow: 'CI', name: 'Lint', ...extra });
  const fetcher = async (url) => {
    const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(T0 / 1000 + 3600) };
    const ghJob = (id, runner, offset) => ({ id, name: 'Lint', status: 'completed', conclusion: 'success', created_at: iso(T0 - 30 * 60_000 - 4000), started_at: iso(T0 - 30 * 60_000 + offset), completed_at: iso(T0 - 29 * 60_000), runner_name: runner, labels: ['dash-x64-light'], html_url: `https://github.com/dashpay/dash/actions/runs/530/job/${id}` });
    if (url.includes('/runs/530/attempts/1/jobs')) return Response.json({ jobs: [ghJob(9, 'r730-light-cccccc', 1000), ghJob(10, 'r730-light-eeeeee', 2000), ghJob(11, 'GitHub Actions 7', 0)] }, { headers });
    if (url.includes('status=')) return Response.json({ workflow_runs: [] }, { headers });
    return new Response('{}', { status: 404, headers });
  };
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => T0, fetcher, github: { id: 'cid', secret: 'sec' } });
  const { id } = ci.addReporter('r730');
  assert.throws(() => ci.ingest(id, { ...report(), pools: Array(9).fill(pool) }), /v1 report/);
  ci.ingest(id, { ...report([poolJob(30, 'r730-light-cccccc'), poolJob(90, 'r730-light-dddddd', { result: 'Failed' })]), runners: [], pools: [pool] });
  await ci.tick();
  const s = ci.summary();
  assert.equal(s.runners.length, 0);
  const p = s.pools[0];
  assert.deepEqual([p.status, p.size, p.online, p.busy, p.idle, p.starting], ['ok', 4, 3, 1, 2, 1]);
  assert.deepEqual(p.running, [{ name: 'r730-light-aaaaaa', since: iso(T0 - 60_000), job: null }]);
  ci.ingest(id, { ...report(), runners: [], pools: [{ ...pool, idle: 0, starting: 0 }] });
  assert.equal(ci.summary().pools[0].status, 'short');
  // Draining empties the pool on purpose: what is left is the capacity, not its size.
  ci.ingest(id, { ...report(), runners: [], pools: [{ ...pool, idle: 0, starting: 0, draining: true }] });
  const drained = ci.summary();
  assert.deepEqual([drained.pools[0].status, drained.totals.runners, drained.totals.online], ['draining', 1, 1]);
  ci.ingest(id, { ...report(), runners: [], pools: [pool] });
  // Two ledger jobs of 30 s, plus the runner busy for the last minute.
  assert.deepEqual([p.day.jobs, p.day.failed, p.day.busySec], [3, 1, 120]);
  // A second controller's light pool on the same reporter keeps its own jobs.
  ci.ingest(id, { ...report(), runners: [], pools: [pool, { ...pool, controller: 'other', instances: [] }] });
  assert.deepEqual(ci.summary().pools.map((x) => x.day.jobs), [3, 0]);
  ci.ingest(id, { ...report(), runners: [], pools: [pool] });
  assert.equal(p.hours.length, 48);
  assert.deepEqual([s.totals.runners, s.totals.online, s.totals.busy, s.totals.jobs24h, s.totals.failed24h, s.totals.light24h], [4, 3, 1, 0, 0, 2]);
  // Light-pool jobs are counted apart from the real ones, not in the daily columns.
  assert.deepEqual([s.daily.at(-1).succeeded, s.daily.at(-1).failed, s.daily.at(-1).light, s.daily.at(-1).lightRunnerHours], [0, 0, 2, 0.02]);
  // The runner is gone, but its job is matched on GitHub by the name it ran under.
  const timed = s.recent.find((j) => j.runnerName === 'r730-light-cccccc');
  assert.equal(timed.queueSec, 5);
  assert.equal(timed.url, 'https://github.com/dashpay/dash/actions/runs/530/job/9');
  // Its run was complete when fetched; a job of the same run reported a minute later is still timed.
  ci.ingest(id, { ...report([poolJob(30, 'r730-light-eeeeee', { start: iso(T0 - 30 * 60_000 + 2000) })]), runners: [], pools: [pool] });
  assert.equal(ci.summary().recent.find((j) => j.runnerName === 'r730-light-eeeeee').queueSec, 6);

  const pub = ci.publicSummary();
  const text = JSON.stringify(pub);
  for (const leak of ['r730', 'cccccc']) assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.equal(pub.pools[0].hostLabel, 'macOS host 1');
  assert.deepEqual(pub.pools[0].running, [{ since: iso(T0 - 60_000), job: null }]);
  assert.equal(pub.recent[0].runnerName, 'macOS host 1 · light pool');

  // No report for four minutes: the pool is offline and none of it counts as online.
  let later = T0;
  const stale = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => later });
  stale.ingest(stale.addReporter('r730').id, { ...report(), runners: [], pools: [pool] });
  later += 4 * 60_000;
  const off = stale.summary();
  assert.deepEqual([off.pools[0].status, off.pools[0].online, off.pools[0].running.length, off.totals.online], ['offline', 0, 0, 0]);
});

test('a pool is below size when it lacks over half its runners, or any for five minutes of reports', () => {
  let now = T0;
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => now });
  const { id } = ci.addReporter('r730');
  const light = (idle, extra = {}) => ({ name: 'light', controller: 'r730', backend: 'docker', labels: ['dash-x64-light'], size: 8, idle, busy: 0, starting: 0, draining: false, at: iso(now), instances: [], ...extra });
  const send = (...pools) => { ci.ingest(id, { ...report(), at: iso(now), runners: [], pools }); return ci.summary().pools.map((p) => p.status); };
  const minutes = (n, ...pools) => { let last; for (let i = 0; i < n; i++) { now += 60_000; last = send(...pools); } return last; };

  assert.deepEqual(send(light(7)), ['ok'], 'one runner missing in one report');
  assert.equal(ci.summary().pools[0].online, 7, 'the count still shows it');
  assert.deepEqual(send(light(4)), ['ok'], 'half');
  assert.deepEqual(send(light(3)), ['short'], 'less than half');
  assert.deepEqual(send(light(3, { starting: 1 })), ['ok'], 'a starting runner counts');
  assert.deepEqual(send(light(0)), ['offline']);

  assert.deepEqual(send(light(8)), ['ok']);
  assert.deepEqual(minutes(5, light(7)), ['ok'], 'four minutes');
  assert.deepEqual(minutes(1, light(6)), ['short'], 'five minutes, however many are missing');
  assert.equal(ci.publicSummary().pools[0].status, 'short');
  assert.deepEqual(minutes(1, light(8)), ['ok'], 'full again');
  assert.deepEqual(minutes(5, light(7)), ['ok'], 'counted from the new shortfall');

  // Reports stop: time without one proves nothing, before or after it is stale.
  now += 2 * 60_000;
  assert.equal(ci.summary().pools[0].status, 'ok');
  now += 10 * 60_000;
  assert.equal(ci.summary().pools[0].status, 'offline');
  assert.deepEqual(send(light(7)), ['ok']);

  // Two controllers' pools of one name are timed apart; draining is no shortfall.
  assert.deepEqual(minutes(6, light(7), light(8, { controller: 'other' })), ['short', 'ok']);
  assert.deepEqual(minutes(1, light(7), light(7, { controller: 'other' })), ['short', 'ok']);
  assert.deepEqual(minutes(1, light(7, { draining: true })), ['draining']);
  assert.deepEqual(minutes(1, light(7)), ['ok']);
});

test('pools without a job ledger: busy time is sampled from the busy runners each report lists', () => {
  let now = T0;
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const ci = createCi({ dataDir, clock: () => now });
  const { id } = ci.addReporter('r730');
  const busy = (name, sinceMs) => ({ name, state: 'busy', since: iso(sinceMs) });
  const build = (instances) => ({ name: 'build', controller: 'r730', backend: 'qemu-vm', labels: ['self-hosted', 'dash-x64-build'], size: 2, idle: 2 - instances.length, busy: instances.length, starting: 0, draining: false, at: iso(now), instances });
  const send = (instances, jobs = []) => ci.ingest(id, { ...report(jobs), at: iso(now), runners: [], pools: [build(instances)] });
  // Busy since 30 minutes ago, still busy ten minutes later, then gone. Names
  // from another controller, and a later `since` for a known runner, are ignored.
  send([busy('r730-build-aaaaaa', T0 - 30 * 60_000), busy('other-build-ffffff', T0 - 30 * 60_000)]);
  now += 10 * 60_000;
  send([busy('r730-build-aaaaaa', T0 - 5 * 60_000), busy('r730-build-bbbbbb', now - 60_000)]);
  now += 10 * 60_000;
  send([busy('r730-build-bbbbbb', T0 + 9 * 60_000)]);
  // aaaaaa: 40 min up to its last busy report; bbbbbb: 11 min and running.
  let p = ci.summary().pools[0];
  assert.deepEqual([p.day.jobs, p.day.failed, p.day.busySec], [2, 0, (40 + 11) * 60]);
  now += 2 * 60_000; // a running job keeps counting until the report goes stale
  assert.equal(ci.summary().pools[0].day.busySec, (40 + 13) * 60);
  now += 2 * 60_000;
  assert.equal(ci.summary().pools[0].day.busySec, (40 + 11) * 60);
  now -= 2 * 60_000;
  const hour = ci.summary().pools[0].hours.find((x) => x.hour === '2026-09-29T11:00Z');
  assert.equal(hour.busy, 30 / 120); // 30 of its 2 runners' 120 minutes
  assert.ok(ci.summary().totals.utilization24h > 0);
  // Once the ledger has a runner's finished job, the job is used instead of its span,
  // even while a report still lists the runner busy.
  const ledgered = { runner: 'r730-build-bbbbbb', runnerName: 'r730-build-bbbbbb', name: 'build', start: iso(T0 + 9 * 60_000), end: iso(now - 60_000), result: 'Failed', pool: 'build' };
  send([], [ledgered]);
  send([busy('r730-build-bbbbbb', T0 + 9 * 60_000)]);
  p = ci.summary().pools[0];
  assert.deepEqual([p.day.jobs, p.day.failed, p.day.busySec], [2, 1, (40 + 12) * 60]);
  assert.ok(!JSON.stringify(ci.publicSummary()).includes('aaaaaa'));
  // A job stopped at its time limit has no end in the ledger: its span keeps the busy time.
  now += 60_000;
  send([busy('r730-build-cccccc', now - 10 * 60_000)]);
  now += 60_000;
  const abandoned = { runner: 'r730-build-cccccc', runnerName: 'r730-build-cccccc', name: 'build', start: iso(now - 11 * 60_000), end: null, result: 'Abandoned', pool: 'build' };
  send([], [abandoned]);
  p = ci.summary().pools[0];
  assert.deepEqual([p.day.jobs, p.day.busySec], [3, (40 + 12 + 10) * 60]);
  // A `since` ahead of the server's clock starts now; the host's clock skew is measured from its `at`.
  // A job that started over 24 hours ago adds busy time but not to the day's count.
  ci.ingest(id, { ...report(), at: iso(now - 60_000), runners: [], pools: [build([busy('r730-build-dddddd', now + 60 * 60_000), busy('r730-build-eeeeee', now - 3 * 60_000), busy('r730-build-gggggg', now - 25 * 3_600_000)])] });
  const spans = JSON.parse(readFileSync(join(dataDir, 'ci', 'hosts', `${id}.json`), 'utf8')).spans;
  assert.deepEqual([spans['r730-build-dddddd'].start, spans['r730-build-eeeeee'].start], [now, now - 2 * 60_000]);
  assert.equal(ci.summary().pools[0].day.jobs, 3 + 2);
  assert.equal(spans['other-build-ffffff'], undefined);
  // Spans older than the 48-hour strip are dropped.
  now += 50 * 3_600_000;
  send([]);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'ci', 'hosts', `${id}.json`), 'utf8')).spans, {});
});

test('a pool lists the job each busy runner runs, from the org Actions queue, oldest first', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const q = createOrgQueue({ dataDir, secret: 's', clock: () => T0 });
  const ci = createCi({ dataDir, clock: () => T0, runningJobs: q.runningJobs });
  const ghJob = (id, name, runner, repo, priv, status = 'in_progress') => q.webhook('workflow_job', { organization: { login: 'dashpay' }, repository: { full_name: repo, private: priv },
    workflow_job: { id, run_id: 900 + id, run_attempt: 1, workflow_name: priv ? 'Deploy prod' : 'Tests', name, status, labels: ['self-hosted', 'dash-x64-build'], created_at: iso(T0 - 12 * 60_000),
      started_at: iso(T0 - 9 * 60_000), runner_name: runner, runner_group_name: 'Default', head_branch: 'feat/x', html_url: `https://github.com/${repo}/actions/runs/${900 + id}/job/${id}` } });
  ghJob(1, 'Rust workspace tests', 'r730-build-aaaaaa', 'dashpay/platform', false);
  ghJob(2, 'ship it', 'r730-build-bbbbbb', 'dashpay/secret-infra', true);
  ghJob(3, 'Lint', 'r730-build-dddddd', 'dashpay/platform', false);
  ghJob(3, 'Lint', 'r730-build-dddddd', 'dashpay/platform', false, 'completed');
  const { id } = ci.addReporter('r730');
  const busy = (name, min) => ({ name, state: 'busy', since: min == null ? null : iso(T0 - min * 60_000) });
  const build = { name: 'build', controller: 'r730', backend: 'qemu-vm', labels: ['self-hosted', 'dash-x64-build'], size: 4, idle: 0, busy: 4, starting: 0, draining: false, at: iso(T0),
    instances: [busy('r730-build-eeeeee'), busy('r730-build-dddddd', 3), busy('r730-build-bbbbbb', 5), busy('r730-build-aaaaaa', 9), busy('r730-build-cccccc', 20)] };
  // A runner running, for over a day, a job of a private repository the ledger has not seen finish.
  const longJob = { name: 'ship it', start: iso(T0 - 25 * 3_600_000), repo: 'dashpay/secret-infra', runId: 7, workflow: 'Deploy prod' };
  ci.ingest(id, { ...report([], { busy: true, job: longJob }), pools: [build] });

  const running = ci.summary().pools[0].running;
  assert.deepEqual(running.map((i) => i.name), ['r730-build-cccccc', 'r730-build-aaaaaa', 'r730-build-bbbbbb', 'r730-build-dddddd', 'r730-build-eeeeee']);
  // Not (yet) known to GitHub, or its job already finished: listed without a job.
  assert.deepEqual([running[0].job, running[3].job, running[4].job], [null, null, null]);
  assert.deepEqual(running[1].job, { repo: 'dashpay/platform', private: false, runId: 901, workflow: 'Tests', name: 'Rust workspace tests', start: iso(T0 - 9 * 60_000), url: 'https://github.com/dashpay/platform/actions/runs/901/job/1' });
  assert.equal(running[2].job.name, 'ship it');

  const pub = ci.publicSummary();
  assert.deepEqual(pub.pools[0].running, [
    { since: iso(T0 - 20 * 60_000), job: null },
    { since: iso(T0 - 9 * 60_000), job: { name: 'Rust workspace tests', repo: 'dashpay/platform', workflow: 'Tests', start: iso(T0 - 9 * 60_000) } },
    // Signed out, when a private job runs stays private: the runner only reads as busy.
    { since: iso(T0 - 5 * 60_000), job: null },
    { since: iso(T0 - 3 * 60_000), job: null },
    { since: null, job: null },
  ]);
  // The running job counts in the runner's day only if it started within it.
  assert.equal(ci.summary().runners[0].day.jobs, 0);
  // GitHub marks the repository private, so the runner's job is masked too.
  assert.deepEqual(pub.runners[0].job, { name: null, repo: 'private repository', workflow: 'private workflow', start: longJob.start });
  const text = JSON.stringify(pub);
  for (const leak of ['r730', 'aaaaaa', 'github.com', 'secret-infra', 'ship it', 'Deploy prod', 'feat/x', 'Default']) assert.ok(!text.includes(leak), `leaked ${leak}`);
});

test('signed out, a runner shows its running job only when the reporter says the repository is public', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-'));
  const ci = createCi({ dataDir, clock: () => T0 });
  const start = iso(T0 - 4 * 60_000);
  const shownFor = (visibility) => {
    const { id } = ci.addReporter(`host-${visibility}`);
    ci.ingest(id, report([], { busy: true, job: { name: 'ship it', start, repo: 'dashpay/secret-infra', runId: 8, workflow: 'Deploy prod', ...(visibility && { visibility }) } }));
    const pub = ci.publicSummary();
    ci.removeReporter(id);
    return pub.runners[0].job;
  };
  // No ledger entry and no queue match: only the reporter's visibility can tell.
  const masked = { name: null, repo: 'private repository', workflow: 'private workflow', start };
  assert.deepEqual(shownFor('private'), masked);
  assert.deepEqual(shownFor(undefined), masked);
  assert.deepEqual(shownFor('public'), { name: 'ship it', repo: 'dashpay/secret-infra', workflow: 'Deploy prod', start });
});

test('the job ledger is parsed once per change, and a changed one is read again', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ci-')), ci = createCi({ dataDir, clock: () => T0 });
  const id = ci.authenticate(`Bearer ${ci.addReporter('mac').token}`);
  ci.ingest(id, report([job(120, 30)]));
  assert.equal(ci.summary().recent.length, 1);
  const parse = t.mock.method(JSON, 'parse');
  const ledgerReads = () => parse.mock.calls.filter((c) => Array.isArray(c.result)).length;
  ci.summary(); ci.publicSummary();
  assert.equal(ledgerReads(), 0);
  parse.mock.restore();
  ci.ingest(id, report([job(60, 30)]));
  assert.equal(ci.summary().recent.length, 2);
  rmSync(join(dataDir, 'ci', 'jobs'), { recursive: true });
  assert.deepEqual([ci.summary().recent.length, ci.summary().runners.length], [0, 1], 'without ledgers the runners are still shown');
});

test('hour strip and daily chart: jobs count in the hours and on the UTC day they belong to', () => {
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => T0 });
  const id = ci.authenticate(`Bearer ${ci.addReporter('mac').token}`);
  // T0 is noon: 90 minutes across two hours, one job across midnight, one that began before the strip and one long over.
  ci.ingest(id, report([job(150, 90), job(12 * 60 + 30, 60), job(48 * 60, 90), job(5 * 24 * 60, 60)]));
  const s = ci.summary(), busy = Object.fromEntries(s.runners[0].hours.map((h) => [h.hour, h.busy]));
  assert.equal(s.runners[0].hours.length, 48);
  assert.deepEqual(['2026-09-29T09:00Z', '2026-09-29T10:00Z', '2026-09-29T11:00Z'].map((h) => busy[h]), [0.5, 1, 0]);
  assert.deepEqual(['2026-09-28T23:00Z', '2026-09-29T00:00Z'].map((h) => busy[h]), [0.5, 0.5]);
  assert.equal(busy['2026-09-27T13:00Z'], 0.5);
  assert.equal(s.runners[0].day.busySec, 150 * 60);
  assert.deepEqual(Object.fromEntries(s.daily.filter((d) => d.succeeded).map((d) => [d.day, d.succeeded])), { '2026-09-24': 1, '2026-09-27': 1, '2026-09-28': 1, '2026-09-29': 1 });
});

test('host priority and fbox: a pool standing by is no shortfall; sandboxes are shown, without names to visitors', () => {
  const ci = createCi({ dataDir: mkdtempSync(join(tmpdir(), 'ci-')), clock: () => T0 });
  const { id } = ci.addReporter('r730');
  const pool = { name: 'build', controller: 'r730-fast', backend: 'qemu-vm', labels: ['dash-x64-build'], size: 6, target: 0, idle: 0, busy: 0, starting: 0, draining: false, at: iso(T0), instances: [] };
  const box = { id: 'fbx_1', name: 'secret-project', os: 'linux', cpus: 8, memoryMib: 16384, state: 'running', since: iso(T0 - 60_000), expires: iso(T0 + 60_000), evictAt: null };
  const send = (p, sandboxes) => ci.ingest(id, { ...report(), runners: [], pools: [p], sandboxes });
  send(pool, { at: iso(T0), day: { started: 7, hours: 12.5, stopped_for_ci: 1 }, live: [box, { nonsense: true }] });
  const s = ci.summary();
  assert.deepEqual([s.pools[0].status, s.pools[0].target, s.totals.runners], ['standby', 0, 6]);
  assert.deepEqual([s.totals.sandboxes, s.totals.sandboxHours24h, s.hosts[0].sandboxes.live[0].name], [1, 12.5, 'secret-project']);
  assert.deepEqual(s.hosts[0].sandboxes.day, { started: 7, hours: 12.5, stoppedForCi: 1 });
  const pub = ci.publicSummary();
  assert.ok(!/secret-project|fbx_1/.test(JSON.stringify(pub)));
  assert.equal(pub.hosts[0].sandboxes.live[0].cpus, 8);
  send({ ...pool, target: 4, idle: 1 }, null);
  assert.deepEqual([ci.summary().pools[0].status, ci.summary().hosts[0].sandboxes], ['short', null]);
  send({ ...pool, target: undefined }, 'nonsense');
  assert.equal(ci.summary().pools[0].status, 'offline', 'without a target its size counts');
  const [load] = ci.hostLoads({ 'r730-fast': 51 });
  assert.deepEqual(Object.keys(load), ['key', 'share', 'speed']);
  assert.deepEqual([load.key, load.speed], [hostKey('r730-fast'), 51]);
  const loaded = (cpus, five) => { ci.ingest(id, { ...report(), host: { ...report().host, cpus, load: [0, five, 0] }, runners: [], pools: [pool] }); return ci.hostLoads()[0].share; };
  assert.deepEqual([loaded(32, 0), loaded(32, 22), loaded(32, 70), loaded(32, null)], [1, 1, 0.4, null]);
  assert.ok(!JSON.stringify(ci.hostLoads()).includes('r730'));
});
