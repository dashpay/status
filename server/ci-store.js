// The CI history: every finished workflow job in the org, the run it belongs
// to (workflow file, trigger, actor), where its steps spent their time, the
// workflow files each repository has, and the size of its caches. The
// questions the CI pages ask are answered here.
//
//   data/ci/ci.sqlite   jobs and runs for KEEP_DAYS, steps for STEP_DAYS
//
// Synchronous, and a wide window reads several hundred thousand rows: in
// production it runs in a worker thread (ci-store-worker.js), never on the
// thread that answers requests.
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { median, overlap, pctile } from './ci.js';

const MIN = 60, HOUR = 3600, DAY = 86_400;
const KEEP_DAYS = 100;
const STEP_DAYS = 35;
const WINDOWS = { '24h': { sec: DAY, bucket: HOUR }, '7d': { sec: 7 * DAY, bucket: 6 * HOUR }, '30d': { sec: 30 * DAY, bucket: DAY }, '90d': { sec: 90 * DAY, bucket: 3 * DAY } };
// What a signed-out visitor may not group or filter by: it names people, branches and machines.
export const MEMBER_DIMENSIONS = new Set(['runner', 'branch', 'actor']);
export const DIMENSIONS = ['repo', 'file', 'job', 'labels', 'provider', 'group', 'event', 'result', 'runner', 'branch', 'actor'];
// GitHub includes this much Actions cache per repository; past it the least recently used entries go.
export const CACHE_LIMIT = 10 * 2 ** 30;
// Runs of these events on the default branch say whether that branch is healthy.
const BRANCH_EVENTS = ['push', 'schedule', 'workflow_dispatch'];
// What a breakdown can be sorted by.
const SORTS = ['runnerSec', 'jobs', 'runs', 'failRate', 'medianRunSec', 'p90RunSec', 'maxRunSec', 'medianWaitSec', 'p90WaitSec', 'lostSec', 'reruns', 'running'];
// Results (resultOf) that count as a failure.
const BAD = new Set(['failure', 'timed out']);
// What is asked for, or what is answered instead when it is unknown or not for this visitor.
export const windowOf = (v) => (Object.hasOwn(WINDOWS, v) ? v : '7d');
export const dimensionOf = (v, full) => (DIMENSIONS.includes(v) && (full || !MEMBER_DIMENSIONS.has(v)) ? v : 'repo');
export const modeOf = (v) => (['recent', 'failed', 'longest', 'waited'].includes(v) ? v : 'recent');
export const sortOf = (v) => (SORTS.includes(v) ? v : 'runnerSec');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
CREATE TABLE IF NOT EXISTS str (id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS job (id INTEGER PRIMARY KEY, run INTEGER, attempt INTEGER NOT NULL DEFAULT 1, repo INTEGER NOT NULL, priv INTEGER NOT NULL,
  wf INTEGER, name INTEGER, labels INTEGER, grp INTEGER, runner INTEGER, branch INTEGER, q INTEGER, s INTEGER, e INTEGER NOT NULL, c INTEGER,
  ran INTEGER NOT NULL, step INTEGER, steps INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS job_end ON job(e);
CREATE INDEX IF NOT EXISTS job_run ON job(run);
CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY, repo INTEGER NOT NULL, priv INTEGER NOT NULL, path INTEGER, wf INTEGER, event INTEGER, actor INTEGER, branch INTEGER,
  num INTEGER, attempt INTEGER, status TEXT, c INTEGER, created INTEGER NOT NULL, started INTEGER, updated INTEGER, checked INTEGER NOT NULL, jobs INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS run_created ON run(created);
CREATE INDEX IF NOT EXISTS run_name ON run(repo, wf, created);
CREATE INDEX IF NOT EXISTS run_open ON run(repo, created) WHERE status <> 'completed';
CREATE INDEX IF NOT EXISTS run_unread ON run(created) WHERE jobs = 0 AND status = 'completed';
CREATE TABLE IF NOT EXISTS step_day (day INTEGER, repo INTEGER, wf INTEGER, name INTEGER, step INTEGER, priv INTEGER, n INTEGER, sec INTEGER, max INTEGER, failed INTEGER,
  PRIMARY KEY (day, repo, wf, name, step)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS workflow (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, name TEXT, path TEXT NOT NULL, state TEXT);
CREATE TABLE IF NOT EXISTS repo (name TEXT PRIMARY KEY, priv INTEGER NOT NULL, branch TEXT, pushed INTEGER, archived INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cache_day (day INTEGER, repo TEXT, bytes INTEGER, count INTEGER, PRIMARY KEY (day, repo)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
`;

const text = (v, n = 200) => (typeof v === 'string' && v ? v.slice(0, n) : null);
const secOf = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? Math.round(t / 1000) : null; };
const isoOf = (s) => (s == null ? null : new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'));

// A name with a pull request number, a commit or a delivery id in it is a new
// name every time: those parts are taken out, so that its runs add up.
const UNIQUE = /^(\d{3,}|[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const groupName = (name) => name && name.replace(/\(([^()]*)\)/g, (all, inner) => (inner.split(',').some((p) => UNIQUE.test(p.trim())) ? '(…)' : all)).replace(/#\d+/g, '#…');
// Single-use runners get a new name per job; what is wanted is the pool or the service.
export const runnerName = (name) => {
  if (!name) return null;
  if (/^GitHub Actions \d+$/.test(name)) return 'GitHub Actions';
  if (/^blacksmith/i.test(name)) return 'Blacksmith';
  return name.replace(/-[0-9a-f]{6}$/, '');
};
const HOSTED = /^(ubuntu|windows|macos)-/i;
function providerOf(labels, group) {
  if (group === 'GitHub Actions') return 'GitHub-hosted';
  if (/^blacksmith/i.test(group || '') || labels.some((l) => /^blacksmith-/i.test(l))) return 'Blacksmith';
  if (!group && labels.length && labels.every((l) => HOSTED.test(l))) return 'GitHub-hosted';
  return labels.length || group ? 'Self-hosted' : 'Unknown';
}
const resultOf = (c) => (c === 'success' || c === 'neutral' ? 'success' : c === 'failure' || c === 'startup_failure' ? 'failure' : c === 'timed_out' ? 'timed out' : c === 'cancelled' ? 'cancelled' : 'unknown');
// Seconds a finished job ran, and waited for its runner; null when it never ran or that is not known.
const ranFor = (r) => (r.ran && r.s != null ? Math.max(0, r.e - r.s) : null);
const waitedFor = (r) => (r.ran && r.s != null && r.q != null ? Math.max(0, r.s - r.q) : null);

export function createCiStore({ path, historyPath = null, clock = Date.now, log = () => {}, onHidden = () => {} }) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const now = () => Math.floor(clock() / 1000);
  const prepared = new Map();
  const sql = (q) => { let s = prepared.get(q); if (!s) prepared.set(q, s = db.prepare(q)); return s; };
  function transaction(fn) {
    db.exec('BEGIN');
    try { const v = fn(); db.exec('COMMIT'); return v; } catch (e) { db.exec('ROLLBACK'); ids.clear(); strings.clear(); throw e; }
  }

  const ids = new Map(), strings = new Map();
  function idOf(v) {
    if (v == null) return null;
    let i = ids.get(v);
    if (i === undefined) {
      // Looked for first: a question about the jobs of this moment seldom has to write.
      i = sql('SELECT id FROM str WHERE v = ?').get(v)?.id ?? sql('INSERT INTO str (v) VALUES (?)').run(v).lastInsertRowid;
      ids.set(v, i); strings.set(i, v);
    }
    return i;
  }
  function str(i) {
    if (i == null) return null;
    let v = strings.get(i);
    if (v === undefined) { v = sql('SELECT v FROM str WHERE id = ?').get(i)?.v ?? null; strings.set(i, v); }
    return v;
  }

  const meta = (k) => { const r = sql('SELECT v FROM meta WHERE k = ?').get(k); return r ? JSON.parse(r.v) : null; };
  const setMeta = (k, v) => { sql('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v)); };

  // ---- writing ---------------------------------------------------------------
  // A repository known as public turns out to be private: before the next listing says so.
  const hide = (repo) => { if (sql('INSERT INTO repo (name, priv) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET priv = 1 WHERE priv = 0').run(repo).changes) onHidden(); };

  // d: a finished job as ci-queue.js or the REST API has it. A job already
  // known only gains what was missing, and keeps the queue time it has: the
  // webhook saw when a hold ended, the REST API only knows the creation.
  function addJob(d) {
    const e = secOf(d.completedAt);
    if (!Number.isSafeInteger(d.id) || !d.repo || e == null || d.conclusion === 'skipped') return false;
    // Queued after it ended: a passed job that GitHub copied into a re-run of the failed ones (ci-queue.js, apply).
    if (secOf(d.createdAt ?? d.queuedAt) > e + 1) return false;
    if (d.private) hide(d.repo);
    const prior = sql('SELECT steps, c, e FROM job WHERE id = ?').get(d.id);
    const steps = Array.isArray(d.steps) ? d.steps : [];
    const bad = steps.find((x) => x.conclusion === 'failure' || x.conclusion === 'timed_out');
    const v = { run: d.runId ?? null, attempt: d.attempt || 1, repo: idOf(d.repo), priv: d.private ? 1 : 0, wf: idOf(groupName(text(d.workflow))), name: idOf(groupName(text(d.name, 300))),
      labels: idOf(JSON.stringify([...(d.labels || [])].sort())), grp: idOf(text(d.runnerGroup, 100)), runner: idOf(runnerName(text(d.runner, 100))), branch: idOf(text(d.branch)),
      q: secOf(d.queuedAt), s: secOf(d.startedAt), e, c: idOf(text(d.conclusion, 20)), ran: d.ran ? 1 : 0, step: idOf(text(bad?.name)) };
    if (!prior) {
      sql(`INSERT INTO job (id, run, attempt, repo, priv, wf, name, labels, grp, runner, branch, q, s, e, c, ran, step)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.id, v.run, v.attempt, v.repo, v.priv, v.wf, v.name, v.labels, v.grp, v.runner, v.branch, v.q, v.s, v.e, v.c, v.ran, v.step);
    } else {
      // Without a conclusion the end was a guess (ci-queue.js, sweep).
      const settled = prior.c != null || v.c == null;
      sql(`UPDATE job SET run = coalesce(?, run), attempt = max(attempt, ?), priv = ?, wf = coalesce(wf, ?), name = coalesce(name, ?), grp = coalesce(?, grp), runner = coalesce(?, runner),
        branch = coalesce(?, branch), s = coalesce(s, ?), e = ?, c = coalesce(c, ?), ran = max(ran, ?), step = coalesce(step, ?) WHERE id = ?`)
        .run(v.run, v.attempt, v.priv, v.wf, v.name, v.grp, v.runner, v.branch, v.s, settled ? prior.e : e, v.c, v.ran, v.step, d.id);
    }
    if (steps.length && !prior?.steps) {
      const day = Math.floor(e / DAY);
      for (const x of steps) {
        const a = secOf(x.startedAt), b = secOf(x.completedAt), step = idOf(text(x.name));
        if (step == null || x.conclusion === 'skipped' || a == null || b == null || b < a) continue;
        const failed = x.conclusion === 'failure' || x.conclusion === 'timed_out' ? 1 : 0;
        sql(`INSERT INTO step_day (day, repo, wf, name, step, priv, n, sec, max, failed) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
          ON CONFLICT (day, repo, wf, name, step) DO UPDATE SET n = n + 1, sec = sec + excluded.sec, max = max(max, excluded.max), failed = failed + excluded.failed, priv = excluded.priv`)
          .run(day, v.repo, v.wf ?? 0, v.name ?? 0, step, v.priv, b - a, b - a, failed);
      }
      sql('UPDATE job SET steps = 1 WHERE id = ?').run(d.id);
    }
    return !prior;
  }
  const addJobs = (list) => transaction(() => list.reduce((n, d) => n + (addJob(d) ? 1 : 0), 0));

  // r: a workflow run as the REST API and the workflow_run webhook give it.
  function addRun(r, repo) {
    const created = secOf(r?.created_at);
    if (!Number.isSafeInteger(r?.id) || !repo?.full_name || created == null) return;
    const priv = (r.repository?.private ?? repo.private) !== false;
    if (priv) hide(repo.full_name);
    const vals = [idOf(repo.full_name), priv ? 1 : 0, idOf(text(r.path?.split('@')[0], 300)), idOf(groupName(text(r.name))), idOf(text(r.event, 40)), idOf(text(r.triggering_actor?.login || r.actor?.login, 60)),
      idOf(text(r.head_branch)), r.run_number ?? null, r.run_attempt || 1, text(r.status, 20), idOf(text(r.conclusion, 20)), created, secOf(r.run_started_at), secOf(r.updated_at), now()];
    // A late delivery of an earlier state never undoes a finished attempt.
    sql(`INSERT INTO run (id, repo, priv, path, wf, event, actor, branch, num, attempt, status, c, created, started, updated, checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET priv = excluded.priv, path = coalesce(excluded.path, path), wf = excluded.wf, event = excluded.event, actor = excluded.actor, attempt = excluded.attempt, status = excluded.status,
        c = excluded.c, started = excluded.started, updated = excluded.updated, checked = excluded.checked,
        jobs = CASE WHEN excluded.attempt > run.attempt THEN 0 ELSE run.jobs END
      WHERE excluded.attempt > run.attempt OR (excluded.attempt = run.attempt AND (run.status <> 'completed' OR excluded.status = 'completed'))`).run(r.id, ...vals);
  }
  const addRuns = (list, repo) => transaction(() => { for (const r of list) addRun(r, repo); });

  // list: every repository the credentials see. One that is no longer in it was
  // deleted or made private: without a token that is all GitHub says about it.
  function setRepos(list) {
    const before = new Map(sql('SELECT name, priv FROM repo').all().map((r) => [r.name, r.priv])), open = new Set(list.filter((r) => !r.private).map((r) => r.full_name));
    transaction(() => {
      sql('UPDATE repo SET priv = 1, archived = 1').run();
      setMeta('listed', true);
      // A public repository under a name that was private may be another one: nothing read about the old one is kept for it.
      for (const name of open) if (before.get(name) === 1) for (const q of ['DELETE FROM workflow WHERE repo = ?', 'DELETE FROM cache_day WHERE repo = ?']) sql(q).run(name);
      for (const r of list) sql(`INSERT INTO repo (name, priv, branch, pushed, archived) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET priv = excluded.priv, branch = excluded.branch, pushed = excluded.pushed, archived = excluded.archived`)
        .run(r.full_name, r.private ? 1 : 0, text(r.default_branch), secOf(r.pushed_at), r.archived ? 1 : 0);
    });
    files = null; names.clear();
    if ([...before].some(([name, priv]) => !priv && !open.has(name))) onHidden();
  }
  function setWorkflows(repo, list) {
    transaction(() => {
      sql('DELETE FROM workflow WHERE repo = ?').run(repo);
      for (const w of list) if (Number.isSafeInteger(w.id) && text(w.path)) sql('INSERT OR REPLACE INTO workflow (id, repo, name, path, state) VALUES (?, ?, ?, ?, ?)').run(w.id, repo, text(w.name), w.path, text(w.state, 40));
    });
    files = null; names.clear();
  }
  const setCache = (repo, bytes, count) => sql('INSERT INTO cache_day (day, repo, bytes, count) VALUES (?, ?, ?, ?) ON CONFLICT (day, repo) DO UPDATE SET bytes = excluded.bytes, count = excluded.count').run(Math.floor(now() / DAY), repo, bytes, count);

  function prune() {
    const cut = now() - KEEP_DAYS * DAY, day = Math.floor(now() / DAY);
    transaction(() => {
      sql('DELETE FROM job WHERE e < ?').run(cut);
      sql('DELETE FROM run WHERE created < ?').run(cut);
      sql('DELETE FROM step_day WHERE day < ?').run(day - STEP_DAYS);
      sql('DELETE FROM cache_day WHERE day < ?').run(day - KEEP_DAYS);
      // The names of branches, people and runners go with the last row that has them.
      const used = [...['repo', 'wf', 'name', 'labels', 'grp', 'runner', 'branch', 'c', 'step'].map((c) => `SELECT ${c} FROM job`), ...['repo', 'path', 'wf', 'event', 'actor', 'branch', 'c'].map((c) => `SELECT ${c} FROM run`),
        ...['repo', 'wf', 'name', 'step'].map((c) => `SELECT ${c} FROM step_day`), 'SELECT str.id FROM str JOIN repo ON repo.name = str.v'];
      sql(`DELETE FROM str WHERE id NOT IN (SELECT * FROM (${used.join(' UNION ')}) AS u WHERE 1 AND u.repo IS NOT NULL)`).run();
    });
    for (const m of [ids, strings, labelSets, providers, names]) m.clear();
  }
  // Once a day, whether or not anything is read from GitHub.
  function tidy() {
    if (clock() - (meta('pruned') || 0) < DAY * 1000) return;
    prune();
    setMeta('pruned', clock());
  }

  // The queue keeps 14 days of finished jobs of its own (ci-queue.js). Whatever
  // is missing here is taken from it: all of it on the first start, and after
  // that the jobs that finished while this store was not being written.
  function importHistory() {
    if (!historyPath || !existsSync(historyPath)) return 0;
    const known = sql('SELECT 1 FROM job WHERE id = ?');
    let n = 0;
    transaction(() => {
      for (const line of readFileSync(historyPath, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const h = JSON.parse(line);
          if (known.get(h.i)) continue;
          if (addJob({ id: h.i, repo: h.r, private: !!h.p, workflow: h.w, name: h.n, labels: h.l, queuedAt: h.q, startedAt: h.s, completedAt: h.e, conclusion: h.c, ran: !!h.x })) n++;
        } catch { /* a torn line */ }
      }
    });
    return n;
  }
  try { const n = importHistory(); if (n) log(`ci store: ${n} finished jobs taken from the queue's history`); } catch (e) { log('ci store import:', e.message); }

  // ---- the workflow file of a job -------------------------------------------
  // A job names its workflow, not the file. Its run does; for a job whose run
  // is not known, the repository's list of workflows does when the name is in it.
  let files = null;
  function inventory() {
    if (!files) {
      files = new Map();
      for (const w of sql('SELECT repo, name, path, state FROM workflow').all()) {
        if (!files.has(w.repo)) files.set(w.repo, { byName: new Map(), byPath: new Map() });
        const f = files.get(w.repo);
        f.byName.set(w.name, f.byName.has(w.name) ? null : w.path); // two files with one name: neither
        f.byPath.set(w.path, w);
      }
    }
    return files;
  }
  const names = new Map();
  function fileByName(repoId, wfId) {
    const k = `${repoId}|${wfId}`, wf = str(wfId);
    if (!wf) return null;
    if (names.has(k)) return names.get(k);
    const f = inventory().get(str(repoId));
    if (f?.byName.has(wf)) { names.set(k, f.byName.get(wf)); return f.byName.get(wf); }
    // A run named with run-name starts with whatever that says: often the workflow's own name.
    const prefix = f && [...f.byName.keys()].filter((n) => n && wf.startsWith(`${n} `)).sort((x, y) => y.length - x.length)[0];
    // A repository whose workflows cannot be listed: the file its last run of that name came from.
    const file = (prefix && f.byName.get(prefix)) || str(sql('SELECT path FROM run WHERE repo = ? AND wf = ? AND path IS NOT NULL ORDER BY created DESC LIMIT 1').get(repoId, wfId)?.path);
    if (file) names.set(k, file);
    return file;
  }
  const fileOf = (repo, path, wf) => str(path) || fileByName(repo, wf) || `workflow:${str(wf) || 'unknown'}`;
  const titleOf = (repo, file) => (file.startsWith('workflow:') ? file.slice(9) : inventory().get(repo)?.byPath.get(file)?.name || null);

  // Which repositories an answer may name. A job says whether its repository was
  // private when it ran; what counts for a visitor is now. Once GitHub has listed
  // the public ones, a repository that is not among them is not shown.
  function shownRepos(full) {
    if (full) return () => true;
    const listed = meta('listed'), priv = new Map(sql('SELECT str.id, repo.priv FROM repo JOIN str ON str.v = repo.name').all().map((r) => [r.id, r.priv]));
    return (repo) => (listed ? priv.get(repo) === 0 : priv.get(repo) !== 1);
  }

  const labelSets = new Map();
  const labelsOf = (i) => { if (!labelSets.has(i)) labelSets.set(i, JSON.parse(str(i) || '[]')); return labelSets.get(i); };
  const providers = new Map();
  const provider = (r) => { const k = `${r.labels}|${r.grp}`; if (!providers.has(k)) providers.set(k, providerOf(labelsOf(r.labels), str(r.grp))); return providers.get(k); };
  const VALUE = {
    repo: (r) => str(r.repo), file: (r) => fileOf(r.repo, r.path, r.wf), job: (r) => str(r.name) || '—', labels: (r) => str(r.labels), provider,
    group: (r) => str(r.grp) || 'not recorded', event: (r) => str(r.event) || 'not recorded', result: (r) => resultOf(str(r.c)), runner: (r) => str(r.runner) || 'not recorded',
    branch: (r) => str(r.branch) || 'not recorded', actor: (r) => str(r.actor) || 'not recorded',
  };
  // A file belongs to a repository, a job to a file, a branch to a repository.
  const PATH = { file: ['repo', 'file'], job: ['repo', 'file', 'job'], branch: ['repo', 'branch'] };
  const COLS = 'job.id, job.run, job.attempt, job.repo, job.wf, job.name, job.labels, job.grp, job.runner, job.branch, job.q, job.s, job.e, job.c, job.ran, job.step, run.path, run.event, run.actor';

  function matcher(filters, full) {
    const tests = Object.entries(filters || {}).filter(([k, v]) => VALUE[k] && typeof v === 'string' && v && (full || !MEMBER_DIMENSIONS.has(k))).map(([k, v]) => [VALUE[k], v]);
    const shown = shownRepos(full);
    return (r) => shown(r.repo) && tests.every(([f, v]) => f(r) === v);
  }
  // Finished jobs from `from` on, newest last.
  const jobsSince = (from, full, order = '') => sql(`SELECT ${COLS} FROM job LEFT JOIN run ON run.id = job.run WHERE job.e >= ? AND job.e < ? ${full ? '' : 'AND job.priv = 0'} ${order}`).iterate(from, now() + DAY);
  const recordedFrom = (full) => sql(`SELECT min(e) AS e FROM job ${full ? '' : 'WHERE priv = 0'}`).get().e ?? now();
  // Jobs that run or wait now, as rows: they have no conclusion and no end.
  function liveRows(active, full) {
    const find = sql('SELECT path, event, actor FROM run WHERE id = ?');
    return (active || []).filter((j) => full || !j.private).map((j) => {
      const run = j.runId ? find.get(j.runId) : null;
      return { id: j.id, run: j.runId, attempt: 1, repo: idOf(j.repo), wf: idOf(groupName(text(j.workflow))), name: idOf(groupName(text(j.name, 300))), labels: idOf(JSON.stringify([...(j.labels || [])].sort())),
        grp: idOf(text(j.runnerGroup, 100)), runner: idOf(runnerName(text(j.runner, 100))), branch: idOf(text(j.branch)), q: secOf(j.queuedAt), s: secOf(j.startedAt), path: run?.path ?? null, event: run?.event ?? null, actor: run?.actor ?? null };
    });
  }

  // ---- usage: totals, groups and a timeline ----------------------------------
  const blank = (buckets) => ({ jobs: 0, runs: new Set(), ok: 0, failed: 0, timedOut: 0, cancelled: 0, unknown: 0, sec: 0, lostSec: 0, reruns: 0, rerunSec: 0, durs: [], waits: [], max: null, last: 0, running: 0, waiting: 0,
    series: new Array(buckets).fill(0), prev: { jobs: 0, sec: 0, ok: 0, bad: 0, durs: [], waits: [] } });
  function count(g, r, bucket) {
    const res = VALUE.result(r), dur = ranFor(r), wait = waitedFor(r);
    g.jobs++;
    if (r.run) g.runs.add(r.run);
    if (res === 'success') g.ok++; else if (res === 'failure') g.failed++; else if (res === 'timed out') g.timedOut++; else if (res === 'cancelled') g.cancelled++; else g.unknown++;
    if (dur != null) {
      g.sec += dur;
      g.series[bucket] += dur;
      if (res === 'success') g.durs.push(dur); else if (res !== 'unknown') g.lostSec += dur;
      if (g.max == null || dur > g.max) g.max = dur;
      if (r.attempt > 1) g.rerunSec += dur;
    }
    if (r.attempt > 1) g.reruns++;
    if (wait != null) g.waits.push(wait);
    if (r.e > g.last) g.last = r.e;
  }
  function countPrev(p, r) {
    const res = VALUE.result(r), dur = ranFor(r), wait = waitedFor(r);
    p.jobs++;
    if (res === 'success') p.ok++; else if (BAD.has(res)) p.bad++;
    if (dur != null) { p.sec += dur; if (res === 'success') p.durs.push(dur); }
    if (wait != null) p.waits.push(wait);
  }
  const shape = (g, prevKnown) => ({
    jobs: g.jobs, runs: g.runs.size, ok: g.ok, failed: g.failed, timedOut: g.timedOut, cancelled: g.cancelled, unknown: g.unknown, runnerSec: g.sec, lostSec: g.lostSec, reruns: g.reruns, rerunSec: g.rerunSec,
    // How long it takes when it works: a failed job often stops early.
    timed: g.durs.length, medianRunSec: median(g.durs), p90RunSec: pctile(g.durs, 0.9), maxRunSec: g.max, medianWaitSec: median(g.waits), p90WaitSec: pctile(g.waits, 0.9),
    lastAt: g.last ? isoOf(g.last) : null, running: g.running, waiting: g.waiting,
    prev: prevKnown ? { jobs: g.prev.jobs, runnerSec: g.prev.sec, ok: g.prev.ok, failed: g.prev.bad, timed: g.prev.durs.length, medianRunSec: median(g.prev.durs), p90WaitSec: pctile(g.prev.waits, 0.9) } : null,
    failRate: g.ok + g.failed + g.timedOut ? (g.failed + g.timedOut) / (g.ok + g.failed + g.timedOut) : null,
  });

  function usage({ full = false, window = '7d', by = 'repo', filters = {}, active = [], limit = 200, sort = 'runnerSec' } = {}) {
    const w = windowOf(window), dim = dimensionOf(by, full), order = sortOf(sort);
    const { sec, bucket } = WINDOWS[w];
    const to = now(), from = to - sec, first = Math.floor(from / bucket) * bucket;
    const buckets = Math.floor((to - first) / bucket) + 1;
    const recorded = recordedFrom(full), prevKnown = recorded <= from - sec;
    const match = matcher(filters, full);
    const dims = PATH[dim] || [dim];
    const keyOf = dims.length === 1 ? VALUE[dim] : (r) => dims.map((d) => VALUE[d](r)).join('\u0000');
    const groups = new Map(), total = blank(buckets);
    const group = (r) => {
      const k = keyOf(r);
      let g = groups.get(k);
      if (!g) { groups.set(k, g = blank(buckets)); g.dims = Object.fromEntries(dims.map((d) => [d, VALUE[d](r)])); }
      return g;
    };
    const line = Array.from({ length: buckets }, () => ({ success: 0, failure: 0, cancelled: 0, runSec: 0, waitSec: 0, waits: [] }));
    const spread = (a, b, key) => {
      const lo = Math.max(a, from), hi = Math.min(b, to);
      for (let i = Math.floor((lo - first) / bucket); lo < hi && i < buckets && first + i * bucket < hi; i++) line[i][key] += overlap(lo, hi, first + i * bucket, first + (i + 1) * bucket);
    };
    for (const r of jobsSince(prevKnown ? from - sec : from, full)) {
      if (!match(r)) continue;
      if (r.e < from) { countPrev(total.prev, r); countPrev(group(r).prev, r); continue; }
      const at = Math.min(buckets - 1, Math.floor((r.e - first) / bucket));
      count(total, r, at); count(group(r), r, at);
      const res = VALUE.result(r), wait = waitedFor(r), b = line[at];
      if (res === 'success') b.success++; else if (BAD.has(res)) b.failure++; else b.cancelled++;
      if (r.ran && r.s != null) spread(r.s, r.e, 'runSec');
      if (r.q != null) spread(r.q, r.ran && r.s != null ? r.s : r.e, 'waitSec');
      if (wait != null) b.waits.push(wait);
    }
    for (const r of liveRows(active, full)) {
      if (!match(r)) continue;
      const key = r.s != null ? 'running' : 'waiting';
      total[key]++; group(r)[key]++;
      if (r.q != null) spread(r.q, r.s ?? to, 'waitSec');
      if (r.s != null) spread(r.s, to, 'runSec');
    }
    const rows = [...groups.values()].filter((g) => g.jobs || g.running || g.waiting).map((g) => ({ ...g.dims, ...(g.dims.file ? { workflow: titleOf(g.dims.repo, g.dims.file) } : {}), ...shape(g, prevKnown),
      share: total.sec ? g.sec / total.sec : null, series: g.series }));
    const rank = (r) => r[order] ?? -1;
    rows.sort((a, b) => rank(b) - rank(a) || b.runnerSec - a.runnerSec || b.jobs - a.jobs);
    const span = (i) => Math.max(1, Math.min(to, first + (i + 1) * bucket) - Math.max(from, first + i * bucket));
    return {
      public: !full, at: isoOf(to), window: w, windows: Object.keys(WINDOWS), by: dim, dimensions: DIMENSIONS.filter((d) => full || !MEMBER_DIMENSIONS.has(d)),
      from: isoOf(from), recordedFrom: isoOf(recorded), bucketSec: bucket,
      totals: shape(total, prevKnown),
      timeline: line.map((b, i) => ({ at: isoOf(first + i * bucket), recorded: first + (i + 1) * bucket > recorded, success: b.success, failure: b.failure, cancelled: b.cancelled, runnerSec: total.series[i],
        running: b.runSec / span(i), waiting: b.waitSec / span(i), p90WaitSec: pctile(b.waits, 0.9) })),
      groups: rows.length, rows: rows.slice(0, limit),
    };
  }

  // ---- single jobs, and where steps spend their time ---------------------------
  const linkOf = (repo, run, job) => (run ? `https://github.com/${repo}/actions/runs/${run}${job ? `/job/${job}` : ''}` : null);
  function jobView(r, full) {
    const repo = str(r.repo), file = VALUE.file(r);
    return { id: r.id, repo, file, workflow: titleOf(repo, file) || str(r.wf), job: str(r.name) || '—', labels: labelsOf(r.labels), result: VALUE.result(r), attempt: r.attempt, event: str(r.event), step: str(r.step),
      endedAt: isoOf(r.e), runSec: ranFor(r), waitSec: waitedFor(r),
      ...(full ? { branch: str(r.branch), actor: str(r.actor), runner: str(r.runner), url: linkOf(repo, r.run, r.id) } : {}) };
  }
  const SCORE = { recent: null, failed: null, longest: (r) => (r.ran && r.s != null ? r.e - r.s : -1), waited: (r) => (r.ran && r.s != null && r.q != null ? r.s - r.q : -1) };
  function jobs({ full = false, window = '7d', filters = {}, mode = 'recent', limit = 50 } = {}) {
    const m = modeOf(mode), w = windowOf(window);
    const n = Math.min(200, Math.max(1, limit)), match = matcher(filters, full), score = SCORE[m];
    let out = [];
    for (const r of jobsSince(now() - WINDOWS[w].sec, full, score ? '' : 'ORDER BY job.e DESC')) {
      if (!match(r) || (m === 'failed' && !BAD.has(VALUE.result(r)))) continue;
      out.push(r);
      if (!score && out.length >= n) break;
      if (score && out.length >= n * 20) out = out.sort((a, b) => score(b) - score(a)).slice(0, n);
    }
    if (score) out = out.sort((a, b) => score(b) - score(a)).slice(0, n);
    return { public: !full, at: isoOf(now()), window: w, mode: m, jobs: out.map((r) => jobView(r, full)) };
  }
  function steps({ full = false, window = '7d', filters = {}, limit = 40 } = {}) {
    const w = windowOf(window);
    const from = Math.floor((now() - WINDOWS[w].sec) / DAY), shown = shownRepos(full), out = new Map();
    for (const r of sql('SELECT * FROM step_day WHERE day >= ?').iterate(from)) {
      if ((!full && r.priv) || !shown(r.repo) || (filters.repo && str(r.repo) !== filters.repo) || (filters.file && fileOf(r.repo, null, r.wf) !== filters.file) || (filters.job && str(r.name) !== filters.job)) continue;
      const k = str(r.step);
      const s = out.get(k) || { step: k, runs: 0, sec: 0, maxSec: 0, failed: 0 };
      s.runs += r.n; s.sec += r.sec; s.maxSec = Math.max(s.maxSec, r.max); s.failed += r.failed;
      out.set(k, s);
    }
    const all = [...out.values()], sec = all.reduce((a, s) => a + s.sec, 0);
    return { public: !full, at: isoOf(now()), window: w, days: STEP_DAYS, sec, steps: all.sort((a, b) => b.sec - a.sec).slice(0, limit).map((s) => ({ ...s, meanSec: s.runs ? s.sec / s.runs : null, share: sec ? s.sec / sec : null })) };
  }

  // ---- how fast each pool host is ------------------------------------------------
  // The same job takes longer on a slower host: every job's median time per host against the
  // median over its hosts, weighted by how often it ran there. 100 is typical, 200 twice as fast.
  const SPEED = { label: 'dash-x64-build', days: 14, minRuns: 3, minSec: 20, minJobs: 5 };
  function speeds() {
    const times = new Map();
    for (const r of sql('SELECT runner, repo, wf, name, labels, s, e, c, ran FROM job WHERE e >= ? AND ran = 1 AND s IS NOT NULL').iterate(now() - SPEED.days * DAY)) {
      if (str(r.c) !== 'success' || !labelsOf(r.labels).includes(SPEED.label)) continue;
      const host = /^(.+)-build$/.exec(str(r.runner) || '')?.[1];
      if (!host) continue;
      const k = `${r.repo}|${r.wf}|${r.name}`;
      if (!times.has(k)) times.set(k, new Map());
      const hosts = times.get(k);
      if (!hosts.has(host)) hosts.set(host, []);
      hosts.get(host).push(r.e - r.s);
    }
    const sums = new Map();
    for (const hosts of times.values()) {
      const medians = [...hosts].filter(([, xs]) => xs.length >= SPEED.minRuns).map(([host, xs]) => [host, median(xs), xs.length]);
      const typical = median(medians.map(([, m]) => m));
      if (medians.length < 2 || typical < SPEED.minSec) continue;
      for (const [host, m, n] of medians) {
        const s = sums.get(host) || { time: 0, runs: 0, jobs: 0 };
        s.time += (m / typical) * n; s.runs += n; s.jobs++;
        sums.set(host, s);
      }
    }
    return Object.fromEntries([...sums].filter(([, s]) => s.jobs >= SPEED.minJobs).map(([host, s]) => [host, Math.round(100 / (s.time / s.runs))]));
  }

  // ---- failures ------------------------------------------------------------------
  function failures({ full = false, window = '7d', filters = {} } = {}) {
    const w = windowOf(window);
    const from = now() - WINDOWS[w].sec, match = matcher(filters, full);
    const byJob = new Map(), attempts = new Map();
    for (const r of jobsSince(from, full)) {
      if (!match(r)) continue;
      const res = VALUE.result(r), bad = BAD.has(res);
      const repo = str(r.repo), file = VALUE.file(r), job = VALUE.job(r), k = `${repo}\u0000${file}\u0000${job}`;
      const g = byJob.get(k) || { repo, file, workflow: titleOf(repo, file), job, jobs: 0, failed: 0, timedOut: 0, lostSec: 0, flakes: 0, steps: new Map(), last: null };
      if (res !== 'cancelled' && res !== 'unknown') g.jobs++;
      if (bad) {
        g[res === 'failure' ? 'failed' : 'timedOut']++;
        g.lostSec += ranFor(r) ?? 0;
        const step = str(r.step) || (res === 'timed out' ? 'timed out' : null);
        if (step) g.steps.set(step, (g.steps.get(step) || 0) + 1);
        if (!g.last || r.e > g.last.e) g.last = r;
      }
      byJob.set(k, g);
      // Jobs whose names were folded into one cannot be told apart.
      if (r.run && !job.includes('(…)') && (bad || r.attempt > 1)) {
        const a = attempts.get(`${r.run}|${r.name}`) || { g, bad: Infinity, ok: 0 };
        if (bad) a.bad = Math.min(a.bad, r.attempt); else if (res === 'success') a.ok = Math.max(a.ok, r.attempt);
        attempts.set(`${r.run}|${r.name}`, a);
      }
    }
    // The same commit failed and then passed when it was run again: nothing in the code changed.
    for (const a of attempts.values()) if (a.ok > a.bad) a.g.flakes++;
    const view = ({ steps: st, last, ...g }) => ({ ...g, failRate: g.jobs ? (g.failed + g.timedOut) / g.jobs : null, lastAt: last ? isoOf(last.e) : null,
      steps: [...st].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([step, n]) => ({ step, count: n })), ...(full && last ? { url: linkOf(g.repo, last.run, last.id) } : {}) });
    const all = [...byJob.values()];
    const branch = branchHealth(full);
    const keep = (x) => ['repo', 'file'].every((k) => !filters[k] || filters[k] === x[k]);
    return {
      public: !full, at: isoOf(now()), window: w,
      totals: { failed: all.reduce((a, g) => a + g.failed + g.timedOut, 0), lostSec: all.reduce((a, g) => a + g.lostSec, 0), flakes: all.reduce((a, g) => a + g.flakes, 0), failingWorkflows: branch.filter((b) => b.failures && keep(b)).length },
      branches: branch.filter((b) => b.failures && keep(b)),
      notStarted: notStarted(from, full).filter(keep),
      flaky: all.filter((g) => g.flakes).sort((a, b) => b.flakes - a.flakes).slice(0, 50).map(view),
      failing: all.filter((g) => g.failed + g.timedOut).sort((a, b) => b.failed + b.timedOut - a.failed - a.timedOut).slice(0, 100).map(view),
    };
  }

  const runsVisible = (full) => { const shown = shownRepos(full); return (r) => full || (!r.priv && shown(r.repo)); };
  const defaults = () => new Map(sql('SELECT name, branch FROM repo WHERE archived = 0').all().map((r) => [r.name, r.branch]));
  // Per workflow file on its repository's default branch: how its last completed run ended and since when it fails.
  function branchHealth(full) {
    const branches = defaults(), out = new Map(), visible = runsVisible(full);
    const events = new Set(BRANCH_EVENTS.map((e) => idOf(e)));
    for (const r of sql("SELECT id, repo, priv, path, wf, event, branch, c, created FROM run WHERE created >= ? AND status = 'completed' ORDER BY created DESC").iterate(now() - 30 * DAY)) {
      const repo = str(r.repo);
      if (!events.has(r.event) || !visible(r) || !branches.get(repo) || str(r.branch) !== branches.get(repo)) continue;
      const c = str(r.c), bad = BAD.has(resultOf(c));
      if (!bad && c !== 'success') continue;
      const file = fileOf(r.repo, r.path, r.wf), k = `${repo}\u0000${file}`;
      let b = out.get(k);
      if (!b) out.set(k, b = { repo, file, workflow: titleOf(repo, file), result: c, failures: 0, since: null, lastRunAt: isoOf(r.created), lastSuccessAt: null, event: str(r.event), ...(full ? { branch: str(r.branch), url: linkOf(repo, r.id) } : {}) });
      if (b.lastSuccessAt) continue;
      if (bad) { b.failures++; b.since = isoOf(r.created); } else b.lastSuccessAt = isoOf(r.created);
    }
    // A file that is gone or switched off fails nobody.
    const live = (b) => { const f = inventory().get(b.repo); return !f || (f.byPath.get(b.file)?.state ?? 'gone') === 'active'; };
    return [...out.values()].filter(live).sort((a, b) => b.failures - a.failures);
  }
  // Runs GitHub could not start at all (an invalid workflow file, a refused reusable workflow): they have no jobs.
  function notStarted(from, full) {
    const visible = runsVisible(full), out = new Map();
    for (const r of sql('SELECT id, repo, priv, path, wf, event, created FROM run WHERE created >= ? AND c = ? ORDER BY created').iterate(from, idOf('startup_failure'))) {
      if (!visible(r)) continue;
      const repo = str(r.repo), file = fileOf(r.repo, r.path, r.wf), k = `${repo}\u0000${file}\u0000${r.event}`;
      const g = out.get(k) || { repo, file, workflow: titleOf(repo, file), event: str(r.event), runs: 0 };
      Object.assign(g, { runs: g.runs + 1, lastAt: isoOf(r.created), ...(full ? { url: linkOf(repo, r.id) } : {}) });
      out.set(k, g);
    }
    return [...out.values()].sort((a, b) => b.runs - a.runs);
  }

  // ---- every workflow file ----------------------------------------------------------
  function workflows({ full = false, window = '7d', active = [] } = {}) {
    const u = usage({ full, window, by: 'file', active, limit: Infinity });
    const visible = runsVisible(full), rows = new Map(), key = (repo, file) => `${repo}\u0000${file}`;
    const repos = new Map(sql('SELECT name, priv, archived FROM repo').all().map((r) => [r.name, r]));
    for (const w of sql('SELECT repo, name, path, state FROM workflow').all()) {
      const r = repos.get(w.repo);
      if (r?.archived || (!full && r?.priv !== 0)) continue;
      rows.set(key(w.repo, w.path), { repo: w.repo, file: w.path, workflow: w.name, state: w.state });
    }
    for (const g of u.rows) {
      const k = key(g.repo, g.file);
      rows.set(k, { state: g.file.startsWith('workflow:') || !inventory().has(g.repo) ? null : 'deleted', ...rows.get(k), ...g });
    }
    // The newest run of each file, whatever started it, and when its schedule last fired.
    const latest = new Map(), scheduled = new Map(), schedule = idOf('schedule');
    for (const r of sql('SELECT id, repo, priv, path, wf, event, status, c, created FROM run WHERE created >= ? ORDER BY created DESC').iterate(now() - 30 * DAY)) {
      if (!visible(r)) continue;
      const k = key(str(r.repo), fileOf(r.repo, r.path, r.wf));
      const c = str(r.c);
      if (!latest.has(k) || (latest.get(k).result === 'skipped' && c !== 'skipped')) latest.set(k, { at: isoOf(r.created), event: str(r.event), status: r.status, result: c, ...(full ? { url: linkOf(str(r.repo), r.id) } : {}) });
      if (r.event === schedule) { if (!scheduled.has(k)) scheduled.set(k, []); const s = scheduled.get(k); if (s.length < 20) s.push(r.created); }
    }
    const health = new Map(branchHealth(full).map((b) => [key(b.repo, b.file), b]));
    const out = [...rows].map(([k, r]) => {
      const s = scheduled.get(k), gaps = s?.slice(1).map((t, i) => s[i] - t) || [], every = gaps.length >= 2 ? median(gaps) : null, b = health.get(k);
      const checked = secOf(meta(`runs:${r.repo}`)) ?? 0;
      return { ...r, latest: latest.get(k) || null, branch: b ? { name: b.branch, result: b.result, failures: b.failures, since: b.since, lastSuccessAt: b.lastSuccessAt } : null,
        // Late only when GitHub was asked recently: otherwise the run may just not be known here yet.
        schedule: s ? { lastAt: isoOf(s[0]), everySec: every, late: every != null && r.state === 'active' && now() - checked < 2 * HOUR && now() - s[0] > Math.max(3 * every, every + 2 * HOUR) } : null };
    });
    return { public: !full, at: u.at, window: u.window, windows: u.windows, recordedFrom: u.recordedFrom, from: u.from, workflows: out.sort((a, b) => (b.runnerSec || 0) - (a.runnerSec || 0) || a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file)) };
  }

  function caches(full) {
    const day = Math.floor(now() / DAY), repos = new Map(sql('SELECT name, priv FROM repo').all().map((r) => [r.name, r.priv]));
    const out = new Map();
    for (const c of sql('SELECT day, repo, bytes, count FROM cache_day WHERE day >= ? ORDER BY day').all(day - 30)) if (full || repos.get(c.repo) === 0) out.set(c.repo, { repo: c.repo, bytes: c.bytes, count: c.count, at: isoOf(c.day * DAY) });
    return [...out.values()].filter((c) => c.bytes).sort((a, b) => b.bytes - a.bytes);
  }

  // What stands out: the facts for the list of things that need a look (ci-attention.js).
  function signals({ full = false } = {}) {
    const files = usage({ full, window: '7d', by: 'file', limit: Infinity }), today = new Map(usage({ full, window: '24h', by: 'file', limit: Infinity }).rows.map((r) => [`${r.repo}|${r.file}`, r]));
    const slower = usage({ full, window: '7d', by: 'job', limit: Infinity }).rows
      .filter((r) => r.prev && r.timed >= 15 && r.prev.timed >= 15 && r.medianRunSec - r.prev.medianRunSec >= 2 * MIN && r.medianRunSec >= 1.3 * r.prev.medianRunSec)
      .map((r) => ({ repo: r.repo, file: r.file, workflow: r.workflow, job: r.job, fromSec: r.prev.medianRunSec, toSec: r.medianRunSec, jobs: r.timed }));
    const failingMore = files.rows.flatMap((w) => {
      const d = today.get(`${w.repo}|${w.file}`);
      if (!d) return [];
      const bad = d.failed + d.timedOut, n = bad + d.ok, before = { bad: w.failed + w.timedOut - bad, n: w.ok + w.failed + w.timedOut - n };
      const rate = n ? bad / n : 0, was = before.n > 0 ? before.bad / before.n : 0;
      return bad >= 5 && before.n >= 20 && rate >= 0.25 && rate >= 2 * was ? [{ repo: w.repo, file: w.file, workflow: w.workflow, failed: bad, jobs: n, rate, was }] : [];
    });
    return { branches: branchHealth(full).filter((b) => b.failures), notStarted: notStarted(now() - DAY, full), late: workflows({ full, window: '24h' }).workflows.filter((w) => w.schedule?.late).map(({ repo, file, workflow, schedule }) => ({ repo, file, workflow, ...schedule })),
      slower, failingMore, caches: caches(full) };
  }

  function health({ full = false } = {}) {
    const n = (q, ...a) => sql(q).get(...a).n;
    const sync = meta('sync');
    return { public: !full, at: isoOf(now()), keepDays: KEEP_DAYS, recordedFrom: isoOf(recordedFrom(full)), jobs: n(`SELECT count(*) AS n FROM job ${full ? '' : 'WHERE priv = 0'}`), runs: n(`SELECT count(*) AS n FROM run ${full ? '' : 'WHERE priv = 0'}`),
      jobsWithoutRun: n(`SELECT count(*) AS n FROM job WHERE NOT EXISTS (SELECT 1 FROM run WHERE run.id = job.run) ${full ? '' : 'AND priv = 0'}`),
      sync: sync && { at: sync.at, goodAt: sync.goodAt, ok: !sync.error, ...(full ? { error: sync.error, rate: sync.rate, unread: n("SELECT count(*) AS n FROM run WHERE jobs = 0 AND status = 'completed'") } : {}) } };
  }

  return {
    addJobs, addRuns, addRun, setRepos, setWorkflows, setCache, prune, tidy, meta, setMeta, sql, str, idOf,
    usage, jobs, steps, failures, speeds, workflows, caches: ({ full = false } = {}) => ({ public: !full, at: isoOf(now()), limit: CACHE_LIMIT, repos: caches(full) }), signals, health,
    close: () => { prepared.clear(); db.close(); },
  };
}
