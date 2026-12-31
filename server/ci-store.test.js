import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCiStore, groupName, runnerName } from './ci-store.js';
import { createRunSync } from './ci-runs.js';
import { attention, lasted } from './ci-attention.js';

const T0 = Date.parse('2026-12-20T12:30:00Z'), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const dir = () => mkdtempSync(join(tmpdir(), 'cis-'));
const open = (more = {}) => createCiStore({ path: ':memory:', clock: () => T0, ...more });
let next = 1;
// Finished `ago` before now after `ran` of running and `waited` of waiting.
const job = ({ ago = HOUR, ran = 10 * MIN, waited = MIN, ...more } = {}) => ({ id: next++, runId: 100, attempt: 1, repo: 'dashpay/dash', private: false, workflow: 'CI', name: 'build', labels: ['ubuntu-24.04'], branch: 'feat/x',
  runner: 'GitHub Actions 7', runnerGroup: 'GitHub Actions', queuedAt: iso(T0 - ago - ran - waited), startedAt: iso(T0 - ago - ran), completedAt: iso(T0 - ago), conclusion: 'success', ran: true, ...more });
const run = (id, more = {}) => ({ id, name: 'CI', path: '.github/workflows/ci.yml', event: 'push', actor: { login: 'octocat' }, head_branch: 'develop', run_attempt: 1, status: 'completed', conclusion: 'success', created_at: iso(T0 - HOUR), updated_at: iso(T0 - HOUR + MIN), ...more });
const dash = { full_name: 'dashpay/dash', private: false }, secret = { full_name: 'dashpay/hotfix', private: true };

test('names that are new every time are folded together', () => {
  assert.equal(groupName('policy / reconcile (kwvg, 1714, event)'), 'policy / reconcile (…)');
  assert.equal(groupName('Manki pull_request.opened on #1724 (3cf82080-fef1-11f1-93ca-01e1e98c850b)'), 'Manki pull_request.opened on #… (…)');
  assert.equal(groupName('test (ubuntu-24.04, 3.12)'), 'test (ubuntu-24.04, 3.12)');
  assert.equal(groupName('build (blacksmith-4vcpu-ubuntu-2404)'), 'build (blacksmith-4vcpu-ubuntu-2404)');
  assert.deepEqual(['GitHub Actions 1000915779', 'r730-fast-build-0a867f', 'mac-runner-pasta', null].map(runnerName), ['GitHub Actions', 'r730-fast-build', 'mac-runner-pasta', null]);
});

test('runner time adds up per repository, workflow file, job, labels and trigger', () => {
  const s = open();
  s.addRuns([run(100), run(200, { name: 'Nightly', path: '.github/workflows/nightly.yml', event: 'schedule' })], dash);
  s.addJobs([job(), job({ ran: 30 * MIN, conclusion: 'failure' }), job({ runId: 200, workflow: 'Nightly', name: 'fuzz', ran: 60 * MIN, labels: ['self-hosted', 'dash-x64-build'], runner: 'r730-fast-build-0a867f', runnerGroup: 'Default' }),
    job({ conclusion: 'cancelled', ran: false, startedAt: null }), job({ conclusion: 'skipped' })]);
  const u = s.usage({ full: true, window: '24h', by: 'file' });
  assert.deepEqual([u.totals.jobs, u.totals.runs, u.totals.runnerSec, u.totals.lostSec, u.totals.cancelled], [4, 2, 100 * 60, 30 * 60, 1]);
  assert.deepEqual(u.rows.map((r) => [r.file, r.runnerSec / 60, r.jobs]), [['.github/workflows/nightly.yml', 60, 1], ['.github/workflows/ci.yml', 40, 3]]);
  assert.equal(u.rows[1].failRate, 0.5, 'a cancelled job is neither a pass nor a failure');
  assert.equal(u.rows[1].medianRunSec, 600, 'how long it takes when it works');
  assert.equal(u.timeline.reduce((a, b) => a + b.runnerSec, 0), u.totals.runnerSec);
  const by = (dim) => s.usage({ full: true, window: '24h', by: dim }).rows;
  assert.deepEqual(by('provider').map((r) => r.provider).sort(), ['GitHub-hosted', 'Self-hosted']);
  assert.deepEqual(by('event').map((r) => r.event), ['schedule', 'push']);
  assert.deepEqual(by('runner').map((r) => r.runner), ['r730-fast-build', 'GitHub Actions']);
  assert.deepEqual(by('actor').map((r) => r.actor), ['octocat']);
  const inside = s.usage({ full: true, window: '24h', by: 'job', filters: { repo: 'dashpay/dash', file: '.github/workflows/nightly.yml' } });
  assert.deepEqual(inside.rows.map((r) => [r.job, r.jobs]), [['fuzz', 1]]);
  s.close();
});

test('running and waiting at once are averaged over time, with the jobs of this moment in them', () => {
  const s = open();
  s.addRuns([run(100)], dash);
  // Both ran the whole hour from 10:00 to 11:00; one had waited from 09:30.
  s.addJobs([job({ ago: 90 * MIN, ran: HOUR, waited: 0 }), job({ ago: 90 * MIN, ran: HOUR, waited: 30 * MIN })]);
  const active = [{ id: 9001, runId: 100, repo: 'dashpay/dash', private: false, workflow: 'CI', name: 'build', labels: ['ubuntu-24.04'], queuedAt: iso(T0 - 15 * MIN), startedAt: null }];
  const u = s.usage({ full: true, window: '24h', by: 'repo', active });
  const at = (h) => u.timeline.find((b) => b.at === `2026-12-20T${h}:00:00Z`);
  assert.deepEqual([at('10').running, at('09').waiting, at('12').waiting], [2, 0.5, 0.5]);
  assert.deepEqual([u.rows[0].running, u.rows[0].waiting], [0, 1]);
  assert.equal(s.usage({ full: true, window: '24h', by: 'file', active }).rows[0].waiting, 1, 'a waiting job is known by its run\'s file');
  s.close();
});

test('the window before is compared only when it was recorded', () => {
  const s = open();
  s.addJobs([job({ ran: 20 * MIN }), job({ ago: 30 * HOUR, ran: 10 * MIN })]);
  assert.equal(s.usage({ full: true, window: '24h' }).totals.prev, null, 'recording began inside it');
  s.addJobs([job({ ago: 60 * HOUR })]);
  const t = s.usage({ full: true, window: '24h' }).totals;
  assert.deepEqual([t.runnerSec, t.prev.runnerSec, t.prev.jobs], [1200, 600, 1]);
  s.close();
});

test('signed out: nothing of a private repository, and no people, branches or runners', () => {
  const s = open();
  s.setRepos([{ ...dash, default_branch: 'develop', pushed_at: iso(T0) }, { ...secret, default_branch: 'main', pushed_at: iso(T0) }, { full_name: 'dashpay/closed', private: true, default_branch: 'main', pushed_at: iso(T0) }]);
  s.setWorkflows('dashpay/hotfix', [{ id: 5, name: 'Secret', path: '.github/workflows/secret.yml', state: 'active' }]);
  s.setCache('dashpay/hotfix', 10 * 2 ** 30, 3);
  s.addRuns([run(100)], dash);
  s.addRuns([run(300, { conclusion: 'failure', head_branch: 'main' }), run(301, { conclusion: 'startup_failure' })], secret);
  s.addJobs([job(), job({ runId: 300, repo: 'dashpay/hotfix', private: true, conclusion: 'failure', steps: [{ name: 'secret step', conclusion: 'failure', startedAt: iso(T0 - HOUR), completedAt: iso(T0 - HOUR + MIN) }] }),
    job({ repo: 'dashpay/closed', runId: 400 })]); // ran while its repository was public; the repository is private now
  const active = [{ id: 1, repo: 'dashpay/hotfix', private: true, name: 'x', labels: ['x'], queuedAt: iso(T0) }];
  const args = { window: '7d', active };
  const all = ['usage', 'jobs', 'steps', 'failures', 'workflows', 'caches', 'signals', 'health'].map((q) => JSON.stringify(s[q](args)));
  assert.ok(!/hotfix|secret|closed/i.test(all.join()), 'no private repository');
  assert.ok(!/octocat|feat\/x|actions\/runs/.test(all.join()), 'no person, branch or link');
  assert.equal(s.usage({ ...args, by: 'actor' }).by, 'repo', 'a dimension that names people is not offered');
  assert.equal(s.usage({ ...args, filters: { branch: 'nope' } }).totals.jobs, 1, 'nor can it be probed with a filter');
  assert.match(JSON.stringify(s.usage({ ...args, full: true })), /hotfix/);
  s.close();
});

test('a job read again only gains what was missing, and its steps count once', () => {
  const s = open();
  const steps = [{ name: 'Run tests', conclusion: 'failure', startedAt: iso(T0 - 70 * MIN), completedAt: iso(T0 - 65 * MIN) }, { name: 'Upload', conclusion: 'skipped', startedAt: iso(T0), completedAt: iso(T0) }];
  // As the queue's 14-day history has it: no run, no runner; its completion was lost, so no conclusion and a guessed end.
  const first = job({ runId: undefined, runner: undefined, runnerGroup: undefined, conclusion: null, completedAt: iso(T0 - 30 * MIN), queuedAt: iso(T0 - 71 * MIN) });
  s.addJobs([first]);
  assert.equal(s.usage({ full: true, window: '24h', by: 'result' }).rows[0].result, 'unknown');
  const again = { ...job({ conclusion: 'failure', queuedAt: iso(T0 - 5 * HOUR), steps }), id: first.id };
  s.addRuns([run(100)], dash);
  s.addJobs([again]); s.addJobs([again]);
  const [j] = s.jobs({ full: true, window: '24h' }).jobs;
  assert.deepEqual([j.result, j.step, j.runSec, j.waitSec, j.file, j.url], ['failure', 'Run tests', 600, 60, '.github/workflows/ci.yml', `https://github.com/dashpay/dash/actions/runs/100/job/${first.id}`]);
  assert.deepEqual(s.steps({ full: true, window: '24h' }).steps.map((x) => [x.step, x.runs, x.sec, x.failed]), [['Run tests', 1, 300, 1]]);
  s.close();
});

test('passed jobs that a re-run of the failed ones copies are not counted again', () => {
  const s = open();
  s.addRuns([run(100, { run_attempt: 2 })], dash);
  const passed = job({ ago: 3 * HOUR, ran: 40 * MIN });
  s.addJobs([passed, job({ ago: 3 * HOUR, conclusion: 'failure', name: 'lint' })]);
  s.addJobs([{ ...passed, id: next++, attempt: 2, createdAt: iso(T0 - 2 * HOUR), queuedAt: iso(T0 - 2 * HOUR) }, job({ ago: HOUR, attempt: 2, name: 'lint' })]);
  const t = s.usage({ window: '24h' }).totals;
  assert.deepEqual([t.jobs, t.runnerSec / 60, t.reruns, t.maxRunSec / 60], [3, 60, 1, 40]);
  assert.equal(s.failures({ window: '24h' }).totals.flakes, 1);
  s.close();
});

test('a repository that leaves the public listing, or sends a private job, is no longer shown', () => {
  const s = open(), listed = (name) => ({ full_name: name, private: false, default_branch: 'main', pushed_at: iso(T0) });
  const seen = () => s.usage({ window: '24h' }).rows.map((r) => r.repo).sort();
  s.setRepos(['a', 'b', 'c'].map((n) => listed(`dashpay/${n}`)));
  s.addJobs(['a', 'b', 'c'].map((n) => job({ repo: `dashpay/${n}` })));
  assert.deepEqual(seen(), ['dashpay/a', 'dashpay/b', 'dashpay/c']);
  s.addJobs([job({ repo: 'dashpay/never-listed' })]);
  s.setRepos([listed('dashpay/a'), listed('dashpay/c')]);
  assert.deepEqual(seen(), ['dashpay/a', 'dashpay/c']);
  s.addJobs([job({ repo: 'dashpay/c', private: true })]);
  assert.deepEqual(seen(), ['dashpay/a']);
  s.close();
});

test('visitors are cut off at once: an empty listing, and a name that another repository took over', () => {
  let hidden = 0;
  const s = open({ onHidden: () => { hidden++; } }), listed = (name, more) => ({ full_name: name, private: false, default_branch: 'main', pushed_at: iso(T0), ...more });
  s.setRepos([listed('dashpay/a')]);
  s.addJobs([job({ repo: 'dashpay/a' })]);
  assert.deepEqual([s.usage({ window: '24h' }).totals.jobs, hidden], [1, 0]);
  s.setRepos([]);
  assert.deepEqual([s.usage({ window: '24h' }).totals.jobs, hidden], [0, 1], 'the last public repository went private');
  s.setRepos([listed('dashpay/b', { private: true })]);
  s.setWorkflows('dashpay/b', [{ id: 9, name: 'Old secret', path: '.github/workflows/secret.yml', state: 'active' }]);
  s.setCache('dashpay/b', 5e9, 2);
  s.setRepos([listed('dashpay/b')]);
  assert.deepEqual([s.workflows({ window: '24h' }).workflows, s.caches().repos], [[], []]);
  s.close();
});

test('once a day what is too old goes, with the names only it had', () => {
  let now = T0;
  const s = open({ clock: () => now }), kept = () => s.sql('SELECT v FROM str').all().map((r) => r.v);
  s.addRuns([run(1, { actor: { login: 'long-gone' } }), run(2, { created_at: iso(T0 + 50 * DAY), actor: { login: 'still-here' } })], dash);
  s.addJobs([job({ runId: 1, branch: 'old-branch', runner: undefined }), job({ runId: 2, ago: -50 * DAY, branch: 'new-branch' })]);
  s.tidy();
  assert.ok(kept().includes('long-gone') && kept().includes('old-branch'));
  now = T0 + 101 * DAY;
  s.tidy();
  assert.ok(!kept().includes('long-gone') && !kept().includes('old-branch') && kept().includes('still-here') && kept().includes('new-branch'));
  assert.deepEqual(s.usage({ full: true, window: '90d', by: 'branch' }).rows.map((r) => [r.repo, r.branch]), [['dashpay/dash', 'new-branch']]);
  s.addJobs([job({ ago: -100 * DAY, branch: 'old-branch' })]);
  assert.equal(s.usage({ full: true, window: '24h', by: 'branch' }).rows[0].branch, 'old-branch', 'and can come back');
  s.close();
});

test('one repository or run that GitHub refuses does not keep the others waiting', async () => {
  let now = T0;
  const s = open({ clock: () => now }), calls = [];
  const api = { rate: () => null, get: async (path) => {
    calls.push(path);
    if (path.startsWith('/orgs/')) return ['bad', 'good'].map((n) => ({ full_name: `dashpay/${n}`, private: false, default_branch: 'main', pushed_at: iso(T0 - (n === 'bad' ? 0 : DAY)) }));
    if (path.includes('/bad/') || path.endsWith('/actions/runs/1')) throw new Error('GitHub 403');
    if (/runs\/\d+$/.test(path)) return run(2, { created_at: iso(T0 - 5 * HOUR) });
    return path.includes('/runs?') ? { workflow_runs: [] } : { workflows: [], active_caches_size_in_bytes: 1 };
  } };
  s.addRuns([1, 2].map((i) => run(i, { status: 'in_progress', conclusion: null, created_at: iso(T0 - 5 * HOUR) })), { full_name: 'dashpay/good', private: false });
  const sync = createRunSync({ store: s, api, org: 'dashpay', clock: () => now });
  for (let i = 0; i < 30; i++) { now += MIN; await sync.tick(); }
  assert.ok(s.meta('runs:dashpay/good') && s.meta('files:dashpay/good') && s.meta('cache:dashpay/good'));
  assert.equal(s.sql('SELECT status FROM run WHERE id = 2').get().status, 'completed');
  assert.ok(calls.filter((c) => c.startsWith('/repos/dashpay/bad/actions/runs')).length <= 6, 'asked again only now and then');
  assert.equal(s.health().sync.goodAt, iso(now), 'the rest is read');
  s.close();
});

test('when GitHub refuses everything the sync stops at once, gives nothing up, and says so', async () => {
  for (const [e, most] of [[Object.assign(new Error('GitHub 429'), { stop: true }), 1], [new Error('GitHub 502'), 5]]) {
    let now = T0, down = false, calls = 0;
    const s = open({ clock: () => now }), names = Array.from({ length: 30 }, (_, i) => ({ full_name: `dashpay/r${i}`, private: false, default_branch: 'main', pushed_at: iso(T0) }));
    const api = { rate: () => null, get: async (path) => { calls++; if (down) throw e; return path.startsWith('/orgs/') ? names : path.includes('/jobs?') ? { jobs: [] } : { workflow_runs: [], workflows: [] }; } };
    const sync = createRunSync({ store: s, api, org: 'dashpay', clock: () => now });
    await sync.tick();
    s.addRuns(Array.from({ length: 10 }, (_, i) => run(50 + i, { created_at: iso(T0 - 5 * HOUR), updated_at: iso(T0 - 4 * HOUR) })), names[0]);
    down = true;
    for (let i = 0; i < 180; i++) { now += MIN; calls = 0; await sync.tick(); assert.ok(calls <= most, `${calls} requests in one tick`); }
    assert.equal(s.sql('SELECT count(*) AS n FROM run WHERE jobs = 0').get().n, 10, 'still to be read');
    const calm = { labels: [], totals: { stuck: 0 }, configured: {} }, items = attention({ signals: s.signals(), health: s.health(), queue: calm, fleet: { stale: [], offline: [] }, now });
    assert.deepEqual(items.map((i) => i.lines[0].text), ['Runs are not being read from GitHub']);
    s.close();
  }
});

test('without its run, a job finds its file by the workflow\'s name when only one file has it', () => {
  const s = open();
  s.setWorkflows('dashpay/dash', [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }, { id: 2, name: 'Manki', path: '.github/workflows/manki.yml', state: 'active' },
    { id: 3, name: 'Twin', path: '.github/workflows/a.yml', state: 'active' }, { id: 4, name: 'Twin', path: '.github/workflows/b.yml', state: 'active' }]);
  s.addJobs(['CI', 'Manki opened on #12 (3cf82080-fef1-11f1-93ca-01e1e98c850b)', 'Twin', 'Other'].map((workflow) => job({ workflow, runId: undefined })));
  assert.deepEqual(s.usage({ window: '24h', by: 'file' }).rows.map((r) => r.file).sort(), ['.github/workflows/ci.yml', '.github/workflows/manki.yml', 'workflow:Other', 'workflow:Twin']);
  // A repository whose workflows are not listed here (private, no token): its runs say it.
  s.addRuns([run(900, { name: 'Release', path: '.github/workflows/release.yml' })], secret);
  s.addJobs([job({ repo: 'dashpay/hotfix', private: true, workflow: 'Release', runId: undefined, steps: [{ name: 'Sign', conclusion: 'success', startedAt: iso(T0 - HOUR), completedAt: iso(T0) }] })]);
  assert.deepEqual(s.steps({ full: true, window: '24h', filters: { repo: 'dashpay/hotfix', file: '.github/workflows/release.yml' } }).steps.map((x) => x.step), ['Sign']);
  s.close();
});

test('the queue\'s own history is taken over once, and gaps are filled on the next start', () => {
  const d = dir(), historyPath = join(d, 'h.jsonl'), path = join(d, 'ci.sqlite');
  const line = (i, ago) => `${JSON.stringify({ i, r: 'dashpay/dash', p: 0, w: 'CI', n: 'build', l: ['x'], q: T0 - ago - 2 * MIN, s: T0 - ago - MIN, e: T0 - ago, c: 'success', x: 1 })}\n`;
  writeFileSync(historyPath, line(501, HOUR) + line(502, 2 * HOUR));
  let s = open({ path, historyPath });
  assert.deepEqual([s.usage({ window: '24h' }).totals.jobs, s.usage({ window: '24h' }).totals.runnerSec], [2, 120]);
  s.close();
  writeFileSync(historyPath, `${line(501, HOUR) + line(503, 3 * HOUR)}{"i":50`);
  s = open({ path, historyPath });
  assert.equal(s.usage({ window: '24h' }).totals.jobs, 3);
  s.close();
});

test('failures: the default branch, flaky jobs, the usual step, and runs that never started', () => {
  const s = open();
  s.setRepos([{ ...dash, default_branch: 'develop', pushed_at: iso(T0) }]);
  s.setWorkflows('dashpay/dash', [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }, { id: 2, name: 'Old', path: '.github/workflows/old.yml', state: 'disabled_manually' }]);
  const at = (h) => iso(T0 - h * HOUR);
  s.addRuns([run(1, { created_at: at(9) }), run(2, { created_at: at(8), conclusion: 'failure' }), run(3, { created_at: at(7), conclusion: 'cancelled' }), run(4, { created_at: at(6), conclusion: 'failure' }),
    run(5, { created_at: at(5), event: 'pull_request' }), // a fork's branch that is also called develop
    run(6, { created_at: at(4), path: '.github/workflows/old.yml', conclusion: 'failure' }), run(7, { created_at: at(3), event: 'check_run', conclusion: 'startup_failure', head_branch: 'x' })], dash);
  const failed = { name: 'Run tests', conclusion: 'failure', startedAt: at(2), completedAt: at(1) };
  s.addJobs([job({ runId: 4, conclusion: 'failure', steps: [failed] }), job({ runId: 4, attempt: 2 }), job({ runId: 2, conclusion: 'timed_out' }), job({ runId: 2, name: 'lint' })]);
  const f = s.failures({ full: true, window: '24h' });
  assert.deepEqual(f.branches.map((b) => [b.file, b.failures, b.since, b.lastSuccessAt]), [['.github/workflows/ci.yml', 2, at(8), at(9)]]);
  assert.ok(f.branches[0].branch === 'develop' && !JSON.stringify([s.failures({ window: '24h' }), s.workflows({ window: '24h' }), s.signals()]).includes('develop'), 'a visitor is not told the branch');
  assert.deepEqual(f.notStarted.map((b) => [b.event, b.runs]), [['check_run', 1]]);
  assert.deepEqual(f.flaky.map((g) => [g.job, g.flakes]), [['build', 1]]);
  assert.deepEqual(f.failing.map((g) => [g.job, g.failed, g.timedOut, g.jobs, g.steps.map((x) => x.step)]), [['build', 1, 1, 3, ['Run tests', 'timed out']]]);
  assert.deepEqual([f.totals.failed, f.totals.failingWorkflows], [2, 1]);
  s.close();
});

test('every workflow file is listed, and a schedule that stopped is late only when GitHub was asked', () => {
  const s = open();
  s.setRepos([{ ...dash, default_branch: 'develop', pushed_at: iso(T0) }]);
  s.setWorkflows('dashpay/dash', [{ id: 1, name: 'Nightly', path: '.github/workflows/nightly.yml', state: 'active' }, { id: 2, name: 'Unused', path: '.github/workflows/unused.yml', state: 'active' }]);
  s.addRuns([10, 9, 8, 7].map((d, i) => run(20 + i, { path: '.github/workflows/nightly.yml', event: 'schedule', created_at: iso(T0 - d * DAY) })), dash);
  const file = (f) => s.workflows({ window: '7d' }).workflows.find((w) => w.file.endsWith(f));
  assert.deepEqual([file('nightly.yml').schedule.everySec, file('nightly.yml').schedule.late, file('unused.yml').latest], [86_400, false, null]);
  s.setMeta('runs:dashpay/dash', iso(T0 - MIN));
  assert.equal(file('nightly.yml').schedule.late, true);
  assert.deepEqual(s.signals().late.map((w) => w.file), ['.github/workflows/nightly.yml']);
  s.close();
});

test('jobs that got slower and workflows that fail more than usual are pointed out', () => {
  const s = open();
  s.addRuns([run(100)], dash);
  const many = (n, more) => Array.from({ length: n }, (_, i) => job({ ago: i * MIN, ...more, ...(more.from ? { ago: more.from + i * MIN } : {}) }));
  s.addJobs([...many(20, { from: 3 * DAY, ran: 15 * MIN }), ...many(20, { from: 10 * DAY, ran: 10 * MIN }), job({ ago: 15 * DAY }), ...many(6, { conclusion: 'failure', ran: MIN })]);
  const x = s.signals({ full: true });
  assert.deepEqual(x.slower.map((j) => [j.job, j.fromSec, j.toSec]), [['build', 600, 900]]);
  assert.deepEqual(x.failingMore.map((w) => [w.file, w.failed, w.was]), [['.github/workflows/ci.yml', 6, 0]]);
  s.close();
});

test('a late delivery does not undo a finished run; a re-run does start it again', () => {
  const s = open();
  const status = () => s.sql('SELECT status, attempt FROM run WHERE id = 1').get();
  s.addRuns([run(1)], dash);
  s.addRuns([run(1, { status: 'in_progress', conclusion: null })], dash);
  assert.equal(status().status, 'completed');
  s.addRuns([run(1, { status: 'queued', conclusion: null, run_attempt: 2 })], dash);
  assert.deepEqual([status().status, status().attempt], ['queued', 2]);
  s.close();
});

test('runs, files, caches and lost jobs are read from GitHub, older days only while there is room', async () => {
  const s = open(), calls = [];
  let left = 4900;
  const answer = (path) => {
    const u = new URL(`https://x${path}`), q = u.searchParams;
    if (u.pathname === '/orgs/dashpay/repos') return [{ ...dash, default_branch: 'develop', pushed_at: iso(T0 - DAY) }];
    if (u.pathname.endsWith('/actions/workflows')) return { workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] };
    if (u.pathname.endsWith('/cache/usage')) return { active_caches_size_in_bytes: 5e9, active_caches_count: 7 };
    if (u.pathname.endsWith('/actions/runs')) {
      const [from, to] = q.get('created').split('..').map(Date.parse), runs = [run(1, { created_at: iso(T0 - 30 * MIN), updated_at: iso(T0 - 20 * MIN) }), run(2, { created_at: iso(T0 - 5 * DAY), updated_at: iso(T0 - 5 * DAY) }), run(3, { created_at: iso(T0 - 5 * DAY), conclusion: 'skipped' })];
      return { workflow_runs: runs.filter((r) => Date.parse(r.created_at) >= from && Date.parse(r.created_at) <= to) };
    }
    const m = /runs\/(\d+)\/jobs$/.exec(u.pathname);
    return { jobs: [{ id: 7000 + Number(m[1]), run_attempt: 1, workflow_name: 'CI', name: 'build', status: 'completed', conclusion: 'success', labels: ['x'], created_at: iso(T0 - 29 * MIN), started_at: iso(T0 - 28 * MIN), completed_at: iso(T0 - 21 * MIN), runner_name: 'r', runner_group_name: 'Default', steps: [] }] };
  };
  const api = { rate: () => ({ remaining: left, reset: (T0 + HOUR) / 1000 }), get: async (path) => { calls.push(path); return answer(path); } };
  const sync = createRunSync({ store: s, api, org: 'dashpay', clock: () => T0 });
  left = 2000; // enough for what is new, not for history
  await sync.tick();
  assert.deepEqual(s.sql('SELECT id FROM run ORDER BY id').all().map((r) => r.id), [1]);
  assert.ok(!calls.some((c) => c.endsWith('/jobs') || c.includes('/jobs?')));
  left = 4900;
  await sync.tick();
  assert.deepEqual(s.sql('SELECT id FROM run ORDER BY id').all().map((r) => r.id), [1], 'a day at a time');
  for (let i = 0; i < 6; i++) await sync.tick();
  assert.deepEqual(s.sql('SELECT id FROM run ORDER BY id').all().map((r) => r.id), [1, 2, 3]);
  assert.deepEqual(calls.filter((c) => c.includes('/jobs?')).map((c) => /runs\/(\d+)/.exec(c)[1]), ['1', '2'], 'each run once, a skipped one never');
  assert.equal(s.usage({ window: '24h', by: 'file' }).rows[0].runnerSec, 2 * 7 * 60);
  assert.deepEqual([s.caches().repos[0].bytes, s.health().sync.ok], [5e9, true]);
  s.close();
});

test('what needs a look: worst first, a few cases each, and no names for a visitor', () => {
  const now = T0, g = (labels, more) => ({ key: JSON.stringify(labels), labels, hosted: false, lastStartedAt: iso(now - HOUR), waiting: 3, oldestWaitingAt: iso(now - 20 * MIN), running: 1, ...more });
  const queue = { labels: [g(['ubuntu-24.04'], { hosted: true, waiting: 40, oldestWaitingAt: iso(now - 3 * HOUR) }), g(['own']), g(['typo'], { lastStartedAt: null }), g(['fine'], { oldestWaitingAt: iso(now - MIN) })],
    totals: { stuck: 2 }, since: iso(now - 9 * DAY), lastEventAt: iso(now), configured: { webhook: true, sweep: 'public' }, sweep: { at: iso(now) } };
  const quiet = { branches: [], notStarted: [], late: [], slower: [], failingMore: [], caches: [] };
  const fleet = { hosts: 2, stale: [], offline: [] };
  const items = attention({ signals: quiet, queue, fleet, health: null, now });
  assert.deepEqual(items.map((i) => [i.id, i.level]), [['no-runner', 'down'], ['wait-hosted', 'down'], ['wait-own', 'warn'], ['stuck', 'info']]);
  assert.match(items[1].title, /^40 jobs wait for GitHub-hosted runners, the oldest for 3 h$/);
  const calm = { ...queue, labels: [], totals: { stuck: 0 } };
  assert.deepEqual(attention({ signals: quiet, queue: calm, fleet, health: null, now }), []);
  assert.deepEqual(attention({ signals: null, queue: calm, fleet, health: null, now }).map((i) => i.id), ['sources'], 'missing history is said, not shown as good news');
  const broken = attention({ signals: { ...quiet, branches: Array.from({ length: 6 }, (_, i) => ({ repo: 'dashpay/dash', file: `.github/workflows/${i}.yml`, workflow: null, branch: 'develop', failures: 2, since: iso(now), lastRunAt: iso(now) })) }, queue: calm, fleet, health: null, now });
  assert.deepEqual([broken[0].id, broken[0].lines.length, broken[0].more], ['branch', 4, 2]);
  assert.deepEqual([lasted(59 * MIN), lasted(90 * MIN), lasted(72 * HOUR)], ['59 min', '1 h 30 min', '3 days']);
});

test('host speeds: the same jobs compared across hosts, slow hosts below 100', () => {
  const s = open();
  s.addRuns([run(100)], dash);
  const on = (host, name, ran, more = {}) => Array.from({ length: 3 }, (_, i) => job({ name, ran, labels: ['dash-x64-build'], runner: `${host}-build-00000${i}`, ...more }));
  for (const n of ['a', 'b', 'c', 'd', 'e']) s.addJobs([...on('fast', n, 8 * MIN), ...on('usual', n, 10 * MIN), ...on('slow', n, 20 * MIN)]);
  // Neither failures, other labels, jobs seen on one host only, nor a host with too few jobs count.
  s.addJobs([...on('slow', 'a', MIN, { conclusion: 'failure' }), ...on('slow', 'a', MIN, { labels: ['dash-x64-light'] }), ...on('fast', 'only-here', 99 * MIN), ...on('new', 'zzz', MIN)]);
  assert.deepEqual(s.speeds(), { fast: 125, usual: 100, slow: 50 });
  s.close();
});
