// Self-hosted CI runners. A reporter on each runner host (ci/reporter) pushes
// host health, runner state and finished jobs every minute; GitHub's API adds
// queue times for public repositories and lists jobs waiting for our runners.
// Hosts running dash-ci-pool also report pools of single-use runners: a new
// runner (and name) per job, so a pool is shown as one row with its capacity.
//
//   data/ci/reporters.json      reporter id -> { label, hash (sha256 of token) }
//   data/ci/hosts/<id>.json     latest report of that host (+ hours it reported,
//                               busy spans of its pool runners, since when a
//                               pool has been below its size)
//   data/ci/jobs/<id>.json      its finished jobs, 30 days
//   data/ci/github.json         per-run GitHub job timing, current queue, and what
//                               GitHub said of failed jobs of pull requests
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';

const DAY = 86_400_000;
const KEEP_DAYS = 30;
const STALE_MS = 3 * 60_000;
// Single-use runners are replaced after every job, so a pool is often a few short
// for a report or two. That is a warning once it lasts this long, or at once when
// the pool has less than half its size.
const POOL_SHORT_MS = 5 * 60_000;
// Busy spans are kept for the 48-hour strip; one per single-use runner.
const SPAN_KEEP_MS = 49 * 3_600_000;
const SPAN_MAX = 2000;
// The queue poll follows runs created within this window.
const QUEUE_WINDOW_MS = DAY;
// Runs asked for per status (GitHub's maximum page).
const RUN_PAGE = 100;
// A failed job of a pull request's run is asked about at GitHub ("superseded" below). The
// producer keeps such a failure back this long for the answer, and only when the last round
// of questions went through and is no older than SUPERSEDED_ALIVE_MS.
const SUPERSEDED_WAIT_MS = 5 * 60_000;
const SUPERSEDED_ALIVE_MS = 10 * 60_000;
// A question GitHub did not answer keeps every failure from waiting, for this long after it was last asked.
const SUPERSEDED_ERROR_MS = 5 * 60_000;
// While GitHub fails, or lists the job as still running, it is asked again: this often in all.
const SUPERSEDED_TRIES = 8;
// Requests one round of these questions may make (a round a minute). A failed job costs two when
// its pull request still stands for the run (the run's jobs and the pull request, shared by the
// jobs of one run) and up to five when it does not, so a round answers four to ten runs, where some
// dozens of jobs fail in an ordinary day. At the worst that is 1,200 of the hour's 5,000 requests.
const SUPERSEDED_REQUESTS_PER_TICK = 20;
// The questions stop while fewer requests than this are left this hour. The job timings and the
// queue poll go on down to 200: what waits for a runner matters more than this.
const SUPERSEDED_FLOOR = 1000;
// A round ends at the third question GitHub fails to answer: each may have taken a whole timeout.
const SUPERSEDED_ERRORS_PER_TICK = 3;
// What a job says, as an error annotation, when it refuses a run its pull request has left
// behind: the runner image selector of dashpay/platform (.github/scripts/runner-image.py).
const SUPERSEDED_SAID = ['This PR run has been superseded'];
// What the runner adds as the last error of a step whose command failed.
const EXITED = /^Process completed with exit code \d+\.$/;
const PULL_REF = /^refs\/pull\/([1-9]\d{0,8})\/merge$/;
const SHA = /^[0-9a-f]{40,64}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

export const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : null);
const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const ts = (v) => (typeof v === 'string' && TS.test(v) && Number.isFinite(Date.parse(v)) ? v : null);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
// owner/name as GitHub allows; never "." or ".." (they would reach other API paths).
const repoOf = (v) => (typeof v === 'string' && REPO.test(v) && !v.split('/').some((p) => p === '.' || p === '..') ? v : null);
export const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
export const pctile = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
export const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
// dash-ci-pool's light pool (dash-x64-light) runs seconds-long housekeeping jobs
// (cache checks, labelers, PR policy): thousands a day that would drown the real
// jobs, so job counts and the daily chart keep them apart.
const isLight = (j) => j.pool === 'light';

const poolKey = (p) => `${p.controller || ''}|${p.name}`;
const poolRunners = (p) => (p.idle || 0) + (p.busy || 0) + (p.starting || 0);
// With host priority a pool may want fewer runners than its size, or none, while faster hosts have some free.
const wanted = (p) => p.target ?? p.size ?? 0;
const belowSize = (p) => !p.error && !p.draining && poolRunners(p) < wanted(p);
// A host's key in the public queue feed: hosts are not named there, but one that knows its name finds itself.
const BUILD_CPUS = 10; // what one build keeps busy
export const hostKey = (controller) => sha256(controller).slice(0, 16);

function cleanJob(j, hostId) {
  const start = ts(j?.start);
  const name = str(j?.name, 300);
  if (!start || !name) return null;
  return {
    host: hostId, runner: str(j.runner, 300), runnerName: str(j.runnerName, 100), name, start, end: ts(j.end),
    result: str(j.result, 20), repo: repoOf(j.repo), runId: int(j.runId), attempt: int(j.attempt) || 1,
    workflow: str(j.workflow), event: str(j.event, 40), headRef: str(j.headRef), ref: str(j.ref), visibility: str(j.visibility, 20), pool: str(j.pool, 40),
  };
}

function cleanReport(b) {
  if (b?.v !== 1 || typeof b.host !== 'object' || !Array.isArray(b.runners) || b.runners.length > 16 || (b.jobs && (!Array.isArray(b.jobs) || b.jobs.length > 500)) || (b.pools && (!Array.isArray(b.pools) || b.pools.length > 8))) throw new Error('not a dash-ci-reporter v1 report');
  const h = b.host;
  const usage = (u) => (u && typeof u === 'object' ? { count: int(u.count), bytes: num(u.bytes), reclaimable: num(u.reclaimable) } : null);
  const docker = h.docker && typeof h.docker === 'object' && !h.docker.error
    ? Object.fromEntries(['images', 'containers', 'volumes', 'buildCache'].map((k) => [k, usage(h.docker[k])]))
    : h.docker?.error ? { error: str(h.docker.error) } : null;
  const job = (j) => (j && typeof j === 'object' ? { name: str(j.name, 300), start: ts(j.start), repo: repoOf(j.repo), runId: int(j.runId), attempt: int(j.attempt) || 1, workflow: str(j.workflow), headRef: str(j.headRef), event: str(j.event, 40), visibility: str(j.visibility, 20) } : null);
  return {
    reporter: str(b.reporter, 20), python: str(b.python, 20), at: ts(b.at),
    host: {
      hostname: str(h.hostname, 100), os: str(h.os, 100), arch: str(h.arch, 20), cpus: int(h.cpus),
      load: Array.isArray(h.load) ? h.load.slice(0, 3).map(num) : [], memTotal: num(h.memTotal), memUsed: num(h.memUsed), uptimeSec: num(h.uptimeSec),
      disks: Array.isArray(h.disks) ? h.disks.slice(0, 6).map((d) => ({ path: str(d?.path, 100), total: num(d?.total), free: num(d?.free) })) : [],
      // More disks than are kept: a disk missing from this list may still be mounted.
      disksCut: Array.isArray(h.disks) && h.disks.length > 6,
      docker,
    },
    runners: b.runners.filter((r) => typeof r?.key === 'string' && r.key).map((r) => ({
      key: str(r.key, 300), name: str(r.name, 100) || str(r.key, 100), pool: str(r?.pool, 100), org: str(r?.org, 100), kind: r?.kind === 'docker' ? 'docker' : 'native',
      container: str(r?.container, 100), version: str(r?.version, 20), listening: r?.listening === true, busy: r?.busy === true, job: job(r?.job),
      diag: r?.diag ? { bytes: num(r.diag.bytes), files: int(r.diag.files) } : null, error: str(r?.error, 300),
      containerState: r?.containerState ? { status: str(r.containerState.status, 20), startedAt: str(r.containerState.startedAt, 40), restarts: int(r.containerState.restarts) } : null,
    })),
    pools: (b.pools || []).filter((p) => typeof p?.name === 'string' && p.name).map((p) => ({
      name: str(p.name, 40), controller: str(p.controller, 40), backend: str(p.backend, 20), labels: Array.isArray(p.labels) ? p.labels.slice(0, 10).map((l) => str(l, 60)).filter(Boolean) : [],
      size: int(p.size) != null ? Math.min(p.size, 1000) : null, target: int(p.target), idle: int(p.idle), busy: int(p.busy), starting: int(p.starting), draining: p.draining === true, at: ts(p.at), error: str(p.error, 300),
      instances: Array.isArray(p.instances) ? p.instances.slice(0, 64).map((i) => ({ name: str(i?.name, 100), state: ['idle', 'busy', 'starting'].includes(i?.state) ? i.state : null, since: ts(i?.since) })).filter((i) => i.name && i.state) : [],
    })),
    sandboxes: cleanSandboxes(b.sandboxes),
    jobs: b.jobs || [],
  };
}

// fbox sandboxes: short-lived VMs for agents, in the memory CI is not using.
function cleanSandboxes(s) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.live)) return null;
  return {
    at: ts(s.at), day: { started: int(s.day?.started) ?? 0, hours: num(s.day?.hours) ?? 0, stoppedForCi: int(s.day?.stopped_for_ci) ?? 0 },
    live: s.live.slice(0, 64).map((x) => ({ id: str(x?.id, 40), name: str(x?.name, 64), os: str(x?.os, 20), cpus: int(x?.cpus), memoryMib: int(x?.memoryMib), state: str(x?.state, 20),
      since: ts(x?.since), expires: ts(x?.expires), evictAt: ts(x?.evictAt) })).filter((x) => x.id),
  };
}

// runningJobs: runner name -> the job it runs now, from the org Actions queue (ci-queue.js).
// timeoutMs: how long one request to GitHub may take.
export function createCi({ dataDir, fetcher = fetch, clock = Date.now, github = null, runningJobs = () => new Map(), log = () => {}, timeoutMs = 15_000 }) {
  const dir = join(dataDir, 'ci');
  const dirs = { hosts: join(dir, 'hosts'), jobs: join(dir, 'jobs') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const reportersPath = join(dir, 'reporters.json');
  const githubPath = join(dir, 'github.json');
  const reporters = () => readJSON(reportersPath, {});

  function addReporter(label) {
    const id = String(label || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
    if (!ID.test(id)) throw new Error('label must contain letters or digits');
    const all = reporters();
    if (Object.hasOwn(all, id)) throw new Error(`reporter ${id} already exists; remove it first to issue a new token`);
    const token = `dcr_${id}_${randomBytes(24).toString('base64url')}`;
    all[id] = { label: String(label).slice(0, 60), hash: sha256(token), createdAt: new Date(clock()).toISOString() };
    writeAtomic(reportersPath, JSON.stringify(all, null, 1));
    return { id, token };
  }
  function removeReporter(id) {
    const all = reporters();
    if (!Object.hasOwn(all, id)) throw new Error('no such reporter');
    delete all[id];
    writeAtomic(reportersPath, JSON.stringify(all, null, 1));
    for (const d of Object.values(dirs)) rmSync(join(d, `${id}.json`), { force: true });
  }
  function authenticate(header) {
    const m = /^Bearer (dcr_[A-Za-z0-9_-]{10,120})$/.exec(header || '');
    if (!m) return null;
    const hash = Buffer.from(sha256(m[1]), 'hex');
    for (const [id, r] of Object.entries(reporters())) {
      const want = Buffer.from(String(r.hash || ''), 'hex');
      if (want.length === hash.length && timingSafeEqual(want, hash)) return id;
    }
    return null;
  }

  const jobKey = (j) => `${j.runnerName || j.runner}|${j.start}|${j.name}`;
  function ingest(id, body) {
    const report = cleanReport(body);
    const now = clock();
    const hostPath = join(dirs.hosts, `${id}.json`);
    const prior = readJSON(hostPath, {});
    // Hours with at least one report: the utilisation strip tells offline from idle.
    const hour = new Date(now).toISOString().slice(0, 13);
    const seen = Object.fromEntries(Object.entries({ ...(prior.seen || {}), [hour]: 1 }).filter(([h]) => Date.parse(`${h}:00:00Z`) > now - 3 * DAY));
    const { jobs, ...rest } = report;
    const incoming = jobs.map((j) => cleanJob(j, id)).filter(Boolean);
    // Pools whose runners run in VMs keep no job ledger (their disks are not
    // trusted), so their busy time is sampled here: the controller reports each
    // busy runner and since when GitHub has called it busy. A span ends at the
    // last report that still lists it busy; once the ledger has the finished job, it wins.
    const spans = { ...(prior.spans || {}) };
    // `since` is on the reporting host's clock: measured back from its own `at`.
    const skew = report.at ? now - Date.parse(report.at) : 0;
    for (const p of report.pools) for (const i of p.instances) {
      if (i.state !== 'busy' || !i.since || (p.controller && !i.name.startsWith(`${p.controller}-${p.name}-`))) continue;
      const since = Math.min(now, Math.max(now - 2 * DAY, Date.parse(i.since) + skew));
      spans[i.name] = { pool: p.name, controller: p.controller, start: spans[i.name]?.start ?? since, end: now };
    }
    // A job that hit its time limit is recorded without an end: its span keeps the busy time.
    for (const j of incoming) if (j.runnerName && j.end) delete spans[j.runnerName];
    const keptSpans = Object.fromEntries(Object.entries(spans).filter(([, v]) => v.end > now - SPAN_KEEP_MS).sort((a, b) => b[1].end - a[1].end).slice(0, SPAN_MAX));
    // After a gap in the reports nobody knows whether the pool stayed short: count again.
    const priorShort = now - Date.parse(prior.receivedAt) <= STALE_MS ? prior.shortSince || {} : {};
    const shortSince = Object.fromEntries(report.pools.filter(belowSize).map((p) => [poolKey(p), priorShort[poolKey(p)] ?? now]));
    writeAtomic(hostPath, JSON.stringify({ id, receivedAt: new Date(now).toISOString(), ...rest, seen, spans: keptSpans, shortSince }));
    if (incoming.length) {
      const path = join(dirs.jobs, `${id}.json`);
      const merged = new Map(readJSON(path, []).map((j) => [jobKey(j), j]));
      for (const j of incoming) merged.set(jobKey(j), j);
      const cut = now - KEEP_DAYS * DAY;
      const kept = [...merged.values()].filter((j) => Date.parse(j.start) > cut).sort((a, b) => a.start.localeCompare(b.start)).slice(-20_000);
      writeAtomic(path, JSON.stringify(kept));
    }
    return { accepted: incoming.length };
  }

  const files = (d) => (existsSync(d) ? readdirSync(d) : []).filter((f) => f.endsWith('.json'));
  const list = (d) => files(d).map((f) => readJSON(join(d, f))).filter(Boolean);
  // The ledgers hold tens of thousands of jobs, so one is parsed again only when its file was replaced
  // (writeAtomic renames a new file into place). Callers share the parsed jobs and must not change them.
  let ledgers = new Map();
  function allJobs() {
    const next = new Map();
    for (const f of files(dirs.jobs)) {
      try {
        const path = join(dirs.jobs, f), st = statSync(path), key = `${st.ino}|${st.size}|${st.mtimeMs}|${st.ctimeMs}`;
        const hit = ledgers.get(f), jobs = hit?.key === key ? hit.jobs : readJSON(path);
        if (jobs) next.set(f, { key, jobs });
      } catch { /* removed since it was listed */ }
    }
    ledgers = next;
    return [...next.values()].flatMap((l) => l.jobs);
  }
  // Every repository a reporter has a job of. No timings and no strips: for a
  // caller that needs the names only.
  const repos = () => [...new Set(allJobs().map((j) => j?.repo).filter((r) => typeof r === 'string' && r.includes('/')))].sort();

  // ---- GitHub: queue time per job, jobs waiting now -----------------------
  const runKey = (j) => `${j.repo}#${j.runId}#${j.attempt || 1}`;
  let gh = readJSON(githubPath, { runs: {}, queue: null, rate: null });
  // A file written before failed jobs of pull requests were asked about has none.
  if (!gh.superseded || typeof gh.superseded !== 'object') gh.superseded = {};
  // `floor`: the requests that must be left this hour for this one to be made.
  async function api(path, floor = 200) {
    if (gh.rate && gh.rate.remaining < floor && gh.rate.reset * 1000 > clock()) throw new Error('GitHub rate limit low; waiting for reset');
    const r = await fetcher(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dash-status', 'X-GitHub-Api-Version': '2022-11-28',
        ...(github ? { Authorization: `Basic ${Buffer.from(`${github.id}:${github.secret}`).toString('base64')}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const remaining = r.headers.get('x-ratelimit-remaining'), reset = r.headers.get('x-ratelimit-reset');
    if (remaining != null && reset != null) gh.rate = { remaining: Number(remaining), reset: Number(reset) };
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status} for ${path.split('?')[0]}`);
    return r.json();
  }
  const compactJob = (j) => ({ id: j.id, name: String(j.name || '').slice(0, 300), status: j.status, conclusion: j.conclusion, createdAt: j.created_at, startedAt: j.started_at, completedAt: j.completed_at, runner: j.runner_name || null, labels: (j.labels || []).slice(0, 10), url: j.html_url });
  // The jobs of a run's attempt as GitHub lists them, or null when it is gone. One listing serves a whole
  // tick: the questions about failed jobs and the timings want the same one. `get`: who pays for the requests.
  let listings = new Map();
  function runJobs(repo, runId, attempt, get = api) {
    const key = `${repo}#${runId}#${attempt}`;
    if (!listings.has(key)) {
      const asked = (async () => {
        const out = [];
        for (let page = 1; page <= 3; page++) {
          const v = await get(`/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
          if (!v) return null;
          out.push(...(v.jobs || []));
          if ((v.jobs || []).length < 100) break;
        }
        return out;
      })();
      listings.set(key, asked);
      // One that failed is asked for again by whoever wants it next.
      asked.catch(() => { if (listings.get(key) === asked) listings.delete(key); });
    }
    return listings.get(key);
  }
  // The job of GitHub's list that a ledger job is: on the same runner where both name one, and
  // started within three minutes of it (the runner's clock against GitHub's). The nearest wins.
  function sameJob(j, listed) {
    const start = Date.parse(j.start);
    let best = null;
    for (const g of listed) {
      if (!g.startedAt || (j.runnerName && g.runner && g.runner !== j.runnerName)) continue;
      const d = Math.abs(Date.parse(g.startedAt) - start);
      if (d < 180_000 && (!best || d < best.d)) best = { d, g };
    }
    return best?.g || null;
  }

  // Pool runners exist for one job, often for seconds: dash-ci-pool names them
  // <controller>-<pool>-<6 hex>, so they are recognised before their job is reported.
  function ourRunners() {
    const hosts = list(dirs.hosts);
    const names = new Set(hosts.flatMap((h) => (h.runners || []).map((r) => r.name)));
    const prefixes = hosts.flatMap((h) => (h.pools || []).filter((p) => p.controller).map((p) => `${p.controller}-${p.name}-`));
    return (name) => typeof name === 'string' && (names.has(name) || prefixes.some((p) => name.startsWith(p) && /^[0-9a-f]{6}$/.test(name.slice(p.length))));
  }
  async function enrich(jobs) {
    const now = clock();
    const due = new Map();
    const isOurs = ourRunners();
    for (const j of jobs) {
      if (!j.repo || !j.runId || j.visibility === 'private' || j.visibility === 'internal' || Date.parse(j.start) < now - 3 * DAY) continue;
      const k = runKey(j), e = gh.runs[k];
      // Incomplete runs are fetched again every 10 minutes for up to 6 hours.
      if (e && (e.complete || e.missing || e.attempts >= 36 || now - e.fetchedAt < 10 * 60_000)) continue;
      due.set(k, j);
      if (due.size >= 20) break;
    }
    for (const [k, j] of due) {
      const e = gh.runs[k] || { attempts: 0 };
      try {
        const all = (await runJobs(j.repo, j.runId, j.attempt || 1))?.map(compactJob);
        // Only jobs our runners ran are kept: timing and served label sets.
        gh.runs[k] = all ? { fetchedAt: now, attempts: e.attempts + 1, complete: all.every((x) => x.status === 'completed'), jobs: all.filter((x) => isOurs(x.runner)) } : { fetchedAt: now, attempts: e.attempts + 1, missing: true };
      } catch (err) {
        gh.runs[k] = { ...e, fetchedAt: now, attempts: e.attempts + 1, error: err.message };
        if (/rate limit/.test(err.message)) break;
      }
    }
    for (const [k, e] of Object.entries(gh.runs)) if (now - e.fetchedAt > 8 * DAY) delete gh.runs[k];
    return due.size > 0;
  }

  // Label sets our runners have served: a queued job wanting one is ours.
  function servedLabels() {
    const sets = new Set();
    const isOurs = ourRunners();
    for (const e of Object.values(gh.runs)) for (const j of e.jobs || []) if (isOurs(j.runner) && j.labels?.length) sets.add(JSON.stringify([...j.labels].sort()));
    return sets;
  }
  async function pollQueue(jobs) {
    const now = clock();
    const repos = [...new Set(jobs.filter((j) => j.repo && j.visibility === 'public' && Date.parse(j.start) > now - 7 * DAY).map((j) => j.repo))].slice(0, 8);
    const served = servedLabels();
    const waiting = [];
    // Repositories whose waiting jobs were listed in full: for these, a job
    // that is not listed is not waiting. A cut-off page proves nothing.
    const covered = [];
    // Every job GitHub lists as queued, whatever its labels. `waiting` is what
    // we show and file cases for; this says which jobs have not left the queue,
    // and that must not depend on which runners report to us today.
    const queued = [];
    let error = null;
    for (const repo of repos) {
      try {
        const runs = new Map(); // a run can move from queued to in progress between the two calls
        let whole = true;
        for (const status of ['queued', 'in_progress']) {
          // A 404 comes back as null: no listing, so no coverage.
          const listing = await api(`/repos/${repo}/actions/runs?status=${status}&per_page=${RUN_PAGE}`);
          const page = listing?.workflow_runs;
          if (!Array.isArray(page)) { whole = false; continue; }
          // Every run with this status, by GitHub's own count. A repository can
          // carry dozens of runs that have sat "queued" for months; they must
          // not make the listing look cut when all of them are in it.
          if (Number.isSafeInteger(listing.total_count) ? listing.total_count > page.length : page.length >= RUN_PAGE) whole = false;
          for (const r of page) runs.set(r.id, r);
        }
        const recent = [...runs.values()].filter((r) => Date.parse(r.created_at) > now - QUEUE_WINDOW_MS);
        if (recent.length > 25) whole = false;
        for (const run of recent.slice(0, 25)) {
          const v = await api(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
          if (!Array.isArray(v?.jobs) || v.jobs.length >= 100) whole = false;
          for (const j of (v?.jobs || []).map(compactJob)) {
            // Waiting for a runner only (not for approval or a concurrency group).
            if (j.status !== 'queued') continue;
            if (Number.isSafeInteger(j.id)) queued.push(j.id);
            const labels = j.labels.map((l) => l.toLowerCase());
            if (!labels.includes('self-hosted') && !served.has(JSON.stringify([...j.labels].sort()))) continue;
            waiting.push({ id: j.id, repo, workflow: String(run.name || '').slice(0, 200), name: j.name, labels: j.labels, createdAt: j.createdAt, runCreatedAt: run.created_at, url: j.url, branch: String(run.head_branch || '').slice(0, 200) });
          }
        }
        if (whole) covered.push(repo);
      } catch (err) { error = err.message; if (/rate limit/.test(err.message)) break; }
    }
    gh.queue = { at: new Date(now).toISOString(), repos, covered, queued, windowMs: QUEUE_WINDOW_MS, jobs: waiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), error };
  }

  // ---- GitHub: failed jobs of a run its pull request has left behind -------
  // A pull request's run can wait in the queue while the pull request is merged,
  // closed or pushed to. A job that only starts after that runs for a commit
  // the pull request no longer stands for: whatever the job is and however it
  // fails, that is no news for anybody (dashpay/platform's "Select compatible
  // runner image" refuses such a run on purpose). So a failed job of a
  // `pull_request` run is asked about once. It is superseded when GitHub's
  // record says that the pull request was closed (merged or not), or that a
  // push took its branch off the run's commit and left it elsewhere,
  //   - after this attempt of the run began and before the job started; or
  //   - while the job was running, before its failing step began, and the job
  //     says so itself (saidSo). A job that was already running may as well
  //     have failed for a reason of its own.
  // The job's name is never what decides, and its word alone never counts: any
  // run can print that sentence, and only GitHub knows the pull request. Public
  // repositories only, as everything asked here. A job GitHub cannot be asked
  // about, or whose record cannot be told from another's, is not superseded.
  const pullOf = (j) => (j.result === 'Failed' && j.event === 'pull_request' && j.visibility === 'public' && j.repo && j.runId ? Number(PULL_REF.exec(j.ref || '')?.[1]) || null : null);
  const supersededKey = (j) => `${runKey(j)}|${j.runnerName || j.runner}|${j.start}`;
  const utc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  // The first step that failed says when the failure began. A job without one (its runner was lost) failed when it started.
  const failedJob = (j) => ({ ...compactJob(j), headSha: j.head_sha, failedAt: (Array.isArray(j.steps) ? j.steps : []).find((s) => s?.conclusion === 'failure')?.started_at || j.started_at });
  // The records of GitHub's list that can be a ledger job: the same name, the same runner, started within
  // three minutes of it (the runner's clock against GitHub's). On a runner that is kept, two jobs of one run
  // can be a minute apart: without the name, one would be taken for the other, and its answer with it.
  function recordsOf(j, listed) {
    const start = Date.parse(j.start);
    return listed.filter((g) => g.name === j.name && g.startedAt && (!j.runnerName || g.runner === j.runnerName) && Math.abs(Date.parse(g.startedAt) - start) < 180_000);
  }
  // Whether a job's error annotations say that it refused the run, and that this is what it ended on: the
  // sentence, and after it nothing but further error lines up to the line on which the process exited.
  // GitHub numbers these lines within one step's log and does not name the step, so this is as near to
  // "the step that failed said so" as its record goes: an error printed among other output is not followed
  // by the exit, and does not count. (Twenty lines at most are looked through: the selector has one or two.)
  function saidSo(notes) {
    const errors = (Array.isArray(notes) ? notes : []).filter((a) => a?.annotation_level === 'failure' && typeof a.message === 'string' && Number.isSafeInteger(a.start_line));
    const at = (path, line) => errors.some((a) => a.path === path && a.start_line === line);
    return errors.some((said) => SUPERSEDED_SAID.includes(said.message.trim()) && errors.some((exit) => EXITED.test(exit.message.trim()) && exit.path === said.path
      && exit.start_line > said.start_line && exit.start_line - said.start_line <= 20
      && Array.from({ length: exit.start_line - said.start_line - 1 }, (_, n) => said.start_line + 1 + n).every((line) => at(said.path, line))));
  }
  // `asked`: the answers of this round, so that two failed jobs of one run ask once. `get`: this round's requests.
  // Null: GitHub has the job, and not as finished yet.
  async function supersededBy(j, pull, asked, get) {
    const once = (what, ask) => { if (!asked.has(what)) asked.set(what, ask()); return asked.get(what); };
    const attempt = j.attempt || 1;
    const listed = await once(`jobs ${runKey(j)}`, async () => (await runJobs(j.repo, j.runId, attempt, get))?.map(failedJob));
    if (!listed) return { done: true }; // the run is gone
    // Not in the list, or more than one record that could be this job's: nothing says which answer is its own.
    const records = recordsOf(j, listed);
    if (records.length !== 1) return { done: true };
    const g = records[0];
    if (g.status !== 'completed') return null;
    const startedAt = Date.parse(g.startedAt), failedAt = Date.parse(g.failedAt);
    // What GitHub does not call a failure (cancelled, say) it has no failing step for.
    if (g.conclusion !== 'failure' || !SHA.test(g.headSha || '') || !Number.isFinite(failedAt)) return { done: true };
    const pr = await once(`pull ${j.repo}#${pull}`, () => get(`/repos/${j.repo}/pulls/${pull}`));
    if (!pr) return { done: true };
    const closedAt = Date.parse(pr.closed_at), closed = closedAt < failedAt;
    // A fork that was deleted leaves no repository: where its branch went cannot be asked.
    const head = pr.head || {}, headRepo = repoOf(head.repo?.full_name);
    // Not closed by then, and at the run's commit now (or nothing says where its branch is): the pull request still stands for the run.
    if (!closed && (!SHA.test(head.sha || '') || head.sha === g.headSha || !headRepo || typeof head.ref !== 'string' || !head.ref)) return { done: true };
    // Left behind means the run was there first. What began when the pull request had already moved on runs on
    // purpose: a workflow for `types: [closed]`, a label put on a closed pull request, a re-run somebody asked for.
    // Only the attempt's own start says so (a re-run keeps the run's creation time): without it, a fault.
    const run = await once(`attempt ${runKey(j)}`, () => get(`/repos/${j.repo}/actions/runs/${j.runId}/attempts/${attempt}`));
    const beganAt = Date.parse(run?.run_started_at);
    if (!Number.isFinite(beganAt)) return { done: true };
    let moved = null;
    if (closed) moved = beganAt < closedAt ? { how: pr.merged_at ? 'merged' : 'closed', at: closedAt } : null;
    else {
      // Open at that moment. Its branch (in the fork, for a fork's pull request) had moved on when, between the
      // attempt's beginning and the failure, a push took it off the run's commit and the last push left it elsewhere.
      const activity = await once(`pushes ${headRepo} ${head.ref}`, () => get(`/repos/${headRepo}/activity?ref=${encodeURIComponent(`refs/heads/${head.ref}`)}&per_page=100`));
      const pushes = (Array.isArray(activity) ? activity : []).map((a) => ({ at: Date.parse(a?.timestamp), from: a?.before, to: a?.after }))
        .filter((a) => a.at > beganAt && a.at < failedAt).sort((a, b) => b.at - a.at);
      const left = pushes.find((a) => a.from === g.headSha);
      if (left && pushes[0].to !== g.headSha) moved = { how: 'pushed', at: left.at };
    }
    if (!moved) return { done: true };
    const superseded = { done: true, how: moved.how, pull, since: utc(moved.at) };
    // The job had not started yet: it ran for a pull request that had moved on, whatever it is.
    if (moved.at < startedAt) return superseded;
    // It was running. Its own word decides, beside GitHub's.
    const notes = Number.isSafeInteger(g.id) ? await once(`notes ${j.repo}#${g.id}`, () => get(`/repos/${j.repo}/check-runs/${g.id}/annotations?per_page=100`)) : null;
    return saidSo(notes) ? superseded : { done: true };
  }
  // Whether failed jobs of pull requests are kept back for their answer, in the log when it changes.
  let holding = null;
  function hold(on, why) {
    if (on === holding) return;
    holding = on;
    log(on ? 'ci superseded: GitHub answers; a failed job of a pull request waits for its answer, five minutes at most'
      : `ci superseded: GitHub was not asked or did not answer (${why}); failed jobs of pull requests are filed without waiting`);
  }
  // One round of questions, newest job first, SUPERSEDED_REQUESTS_PER_TICK requests at most. An answer
  // is kept, whichever it is. True when the file has something new.
  async function checkSuperseded(jobs) {
    const now = clock(), asked = new Map(), current = new Set();
    let changed = false, left = SUPERSEDED_REQUESTS_PER_TICK, errors = 0, stopped = false;
    const get = (path) => {
      if (left <= 0) throw Object.assign(new Error('enough questions for this round'), { full: true });
      left--;
      return api(path, SUPERSEDED_FLOOR);
    };
    for (const j of jobs) {
      const pull = pullOf(j);
      // The producer looks at failures of the last day.
      if (!pull || !(now - Date.parse(j.end) < DAY)) continue;
      const k = supersededKey(j), e = gh.superseded[k];
      current.add(k);
      // Asked again after one more minute each time (the rounds are a minute apart, give or take).
      if (stopped || e?.done || (e && now - e.at < (e.tries - 1) * 60_000 - 10_000)) continue;
      const tries = (e?.tries || 0) + 1;
      try {
        gh.superseded[k] = { ...((await supersededBy(j, pull, asked, get)) || { tries, done: tries >= SUPERSEDED_TRIES }), at: now };
      } catch (err) {
        // The round's requests are used up: the rest is asked in the next one, and nothing is held against this job.
        if (err.full) { stopped = true; continue; }
        // Out of requests for this hour: nothing was asked, so it does not count as a try.
        const limited = /rate limit/.test(err.message);
        gh.superseded[k] = { at: now, tries: limited ? tries - 1 : tries, done: !limited && tries >= SUPERSEDED_TRIES, error: String(err.message).slice(0, 200) };
        // GitHub is out of requests or does not answer (a request that hangs takes its whole timeout): no use asking on.
        if (limited || ++errors >= SUPERSEDED_ERRORS_PER_TICK) stopped = true;
      }
      changed = true;
    }
    for (const [k, e] of Object.entries(gh.superseded)) {
      // An answer goes with its job: two days after it was last asked for, it is dropped.
      if (!(now - e?.at <= 2 * DAY)) { delete gh.superseded[k]; changed = true; }
      // A question whose job has left the day, or the ledger, is not asked again: it is over, answered or not.
      else if (!e.done && !current.has(k)) { e.done = true; changed = true; }
    }
    // Failures are kept back only when this round went through and no question failed in the last minutes: then
    // GitHub answers, and an answer is on its way. An error that is older says nothing of GitHub now.
    const unanswered = Object.values(gh.superseded).find((e) => e.error && now - e.at < SUPERSEDED_ERROR_MS);
    if (unanswered) delete gh.supersededAt; else gh.supersededAt = now;
    hold(!unanswered, unanswered?.error);
    return changed;
  }
  // What the producer and the page are told of a failed job: `superseded` once GitHub said so, and
  // `supersededCheck: 'pending'` for the few minutes the answer may take. Not pending: a job GitHub
  // could not be asked about, one that has waited SUPERSEDED_WAIT_MS, and every job unless the last
  // round of questions went through, and not long ago (GitHub does not answer, or nobody is asking).
  function supersededOf(j, now) {
    if (!pullOf(j)) return null;
    const e = gh.superseded[supersededKey(j)];
    if (e?.how) return { superseded: { how: e.how, pull: e.pull, since: e.since } };
    return !e?.done && !e?.error && now - Date.parse(j.end) < SUPERSEDED_WAIT_MS && now - gh.supersededAt < SUPERSEDED_ALIVE_MS ? { supersededCheck: 'pending' } : null;
  }

  let lastQueue = 0, ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const jobs = allJobs().sort((a, b) => b.start.localeCompare(a.start));
      // First, and saved at once: the producer keeps a failed job of a pull request back for this answer.
      // Whatever goes wrong in it, no failure waits, and the timings and the queue below are still read.
      let asked = true;
      try { asked = await checkSuperseded(jobs); } catch (e) { delete gh.supersededAt; hold(false, e.message); }
      if (asked) writeAtomic(githubPath, JSON.stringify(gh));
      let changed = await enrich(jobs);
      if (clock() - lastQueue >= 2 * 60_000) { lastQueue = clock(); await pollQueue(jobs); changed = true; }
      if (changed) writeAtomic(githubPath, JSON.stringify(gh));
    } catch (e) { log('ci github:', e.message); } finally { ticking = false; listings = new Map(); } // a listing is a minute's truth
  }

  // ---- summary -------------------------------------------------------------
  function timing(j) {
    const e = gh.runs[runKey(j)];
    if (!e?.jobs) return null;
    const g = sameJob(j, e.jobs);
    if (!g) return null;
    const q = (Date.parse(g.startedAt) - Date.parse(g.createdAt)) / 1000;
    return { queueSec: Number.isFinite(q) && q >= 0 ? Math.round(q) : null, url: g.url, labels: g.labels };
  }

  // `whole` is for the incident producer: every waiting job and every job that
  // finished in the last day, instead of the lists cut for display. Closing a
  // case because its job left the queue, or passed later, needs the whole list.
  function summary({ admin = false, whole = false } = {}) {
    const now = clock();
    const hosts = list(dirs.hosts);
    const regs = reporters();
    const jobs = allJobs().map((j) => ({ ...j, ...timing(j), ...supersededOf(j, now) }));
    const dur = (j) => (j.end ? (Date.parse(j.end) - Date.parse(j.start)) / 1000 : null);
    const dayStats = (mine, busyIn) => {
      const day = mine.filter((j) => Date.parse(j.start) > now - DAY);
      return { jobs: day.length, succeeded: day.filter((j) => j.result === 'Succeeded').length, failed: day.filter((j) => j.result === 'Failed').length, canceled: day.filter((j) => j.result === 'Canceled' || j.result === 'Abandoned').length, busySec: Math.round(busyIn(now - DAY, now) / 1000) };
    };
    // [start, end] of the finished jobs that reach into the last 48 hours, the longest anything below looks back.
    const recentSpans = (mine) => mine.filter((j) => j.end).map((j) => [Date.parse(j.start), Date.parse(j.end)]).filter(([, end]) => end > now - 2 * DAY);
    // Busy share of `slots` runners for each of the last 48 hours.
    const hourStrip = (h, busyIn, slots) => {
      const hours = [];
      for (let i = 47; i >= 0; i--) {
        const end = Math.floor(now / 3_600_000) * 3_600_000 + 3_600_000 - i * 3_600_000, start = end - 3_600_000;
        const label = new Date(start).toISOString().slice(0, 13);
        hours.push({ hour: `${label}:00Z`, busy: slots ? Math.min(1, busyIn(start, Math.min(end, now)) / (slots * Math.max(1, Math.min(end, now) - start))) : 0, reported: !!h.seen?.[label] });
      }
      return hours;
    };
    const fboxOf = (h) => (now - Date.parse(h.receivedAt) > STALE_MS ? null : h.sandboxes || null);
    const runners = [], pools = [];
    // Single-use runner names are never reused: a job whose end was missed matches no busy runner.
    const runningOn = runningJobs();
    for (const h of hosts) {
      const stale = now - Date.parse(h.receivedAt) > STALE_MS;
      const hostLabel = regs[h.id]?.label || h.id;
      for (const r of h.runners || []) {
        const mine = jobs.filter((j) => j.host === h.id && (j.runnerName ? j.runnerName === r.name : j.runner === r.key));
        const job = r.busy && !stale ? r.job : null;
        const spans = recentSpans(mine);
        const busyIn = (a, b) => spans.reduce((s, [start, end]) => s + overlap(start, end, a, b), 0)
          + (job?.start ? overlap(Date.parse(job.start), now, a, b) : 0);
        const status = stale ? 'offline' : r.error ? 'error' : !r.listening ? 'offline' : r.busy ? 'busy' : 'idle';
        // The ledger only gets finished jobs: the running one counts, as a pool's running jobs do.
        const day = dayStats(mine, busyIn);
        if (job?.start && Date.parse(job.start) > now - DAY) day.jobs++;
        runners.push({
          host: h.id, hostLabel, hostname: h.host?.hostname, receivedAt: h.receivedAt, stale, status,
          name: r.name || r.key, pool: r.pool, kind: r.kind, container: r.container, version: r.version, error: r.error, containerState: r.containerState,
          job, diag: r.diag,
          day,
          hours: hourStrip(h, busyIn, 1),
        });
      }
      for (const p of h.pools || []) {
        // One reporter may read several controllers: a job belongs to the one its runner name says.
        const mine = jobs.filter((j) => j.host === h.id && j.pool === p.name && (!p.controller || String(j.runnerName).startsWith(`${p.controller}-${p.name}-`)));
        // Jobs shorter than a report interval only show up in the ledger, so busy time comes from it,
        // plus the sampled spans of runners it has no job for (running now, or in a VM pool without a ledger).
        const inLedger = new Set(mine.map((j) => j.runnerName)), finished = new Set(mine.filter((j) => j.end).map((j) => j.runnerName));
        const live = Date.parse(h.receivedAt);
        const sampled = Object.entries(h.spans || {})
          .filter(([name, v]) => v.pool === p.name && (!p.controller || v.controller === p.controller) && !finished.has(name))
          .map(([name, v]) => ({ name, start: v.start, end: v.end === live && !stale ? now : v.end }));
        const spans = recentSpans(mine);
        const busyIn = (a, b) => spans.reduce((s, [start, end]) => s + overlap(start, end, a, b), 0)
          + sampled.reduce((s, v) => s + overlap(v.start, v.end, a, b), 0);
        const day = dayStats(mine, busyIn);
        const size = p.size || 0, count = (k) => (stale ? 0 : p[k] || 0);
        const idle = count('idle'), busy = count('busy'), starting = count('starting'), online = idle + busy;
        // A new runner starts as each one finishes its job: only a shortfall beyond those counts,
        // and only a large or a lasting one is a problem.
        const short = belowSize(p) && (poolRunners(p) < wanted(p) / 2 || live - (h.shortSince?.[poolKey(p)] ?? live) >= POOL_SHORT_MS);
        const status = stale ? 'offline' : p.error ? 'error' : p.draining ? 'draining' : size && !online && !starting ? (p.target === 0 ? 'standby' : 'offline') : short ? 'short' : 'ok';
        pools.push({
          host: h.id, hostLabel, receivedAt: h.receivedAt, stale, status, name: p.name, controller: p.controller, backend: p.backend, labels: p.labels,
          // A drained pool is emptied on purpose; one that shrank still counts the runners it has.
          size, target: p.target ?? null, capacity: p.draining ? online + starting : Math.max(size, online + starting), online, idle, busy, starting, draining: p.draining, error: p.error,
          // Oldest first, each with its job once GitHub has said which runner took it.
          running: stale ? [] : p.instances.filter((i) => i.state === 'busy').sort((a, b) => (a.since ? Date.parse(a.since) : Infinity) - (b.since ? Date.parse(b.since) : Infinity) || 0)
            .map((i) => ({ name: i.name, since: i.since, job: runningOn.get(i.name) || null })),
          // Sampled jobs have no result: they add to the count only (unless the ledger has the unfinished job).
          day: { ...day, jobs: day.jobs + sampled.filter((v) => v.start > now - DAY && !inLedger.has(v.name)).length },
          hours: hourStrip(h, busyIn, size),
        });
      }
    }
    runners.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    pools.sort((a, b) => `${a.hostLabel}|${a.name}`.localeCompare(`${b.hostLabel}|${b.name}`));
    const day = jobs.filter((j) => Date.parse(j.start) > now - DAY);
    const week = jobs.filter((j) => Date.parse(j.start) > now - 7 * DAY);
    const queued = gh.queue?.jobs || [];
    const groups = new Map();
    for (const j of week) {
      const k = `${j.repo || 'unknown'}|${j.workflow || '—'}`;
      if (!groups.has(k)) groups.set(k, { repo: j.repo, workflow: j.workflow, jobs: [] });
      groups.get(k).jobs.push(j);
    }
    const workflows = [...groups.values()].map((g) => {
      const d = g.jobs.map(dur).filter((x) => x != null), q = g.jobs.map((j) => j.queueSec).filter((x) => x != null);
      return { repo: g.repo, workflow: g.workflow, jobs: g.jobs.length, failed: g.jobs.filter((j) => j.result === 'Failed').length, canceled: g.jobs.filter((j) => j.result === 'Canceled' || j.result === 'Abandoned').length,
        medianSec: median(d), p90Sec: pctile(d, 0.9), runnerHours: Math.round(d.reduce((a, b) => a + b, 0) / 36) / 100, medianQueueSec: median(q), p90QueueSec: pctile(q, 0.9) };
    }).sort((a, b) => b.runnerHours - a.runnerHours);
    const hoursOf = (js) => Math.round(js.reduce((a, j) => a + (dur(j) || 0), 0) / 36) / 100;
    const today = Math.floor(now / DAY), byDay = new Map();
    for (const j of jobs) {
      const d = Math.floor(Date.parse(j.start) / DAY);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(j);
    }
    const daily = [];
    for (let i = 13; i >= 0; i--) {
      const start = (today - i) * DAY, all = byDay.get(today - i) || [];
      const js = all.filter((j) => !isLight(j)), light = all.filter(isLight);
      daily.push({ day: new Date(start).toISOString().slice(0, 10), succeeded: js.filter((j) => j.result === 'Succeeded').length, failed: js.filter((j) => j.result === 'Failed').length,
        other: js.filter((j) => j.result !== 'Succeeded' && j.result !== 'Failed').length, runnerHours: hoursOf(js), light: light.length, lightRunnerHours: hoursOf(light) });
    }
    const real24h = day.filter((j) => !isLight(j));
    const dq = day.map((j) => j.queueSec).filter((x) => x != null);
    const online = runners.filter((r) => r.status === 'busy' || r.status === 'idle');
    const sum = (k) => pools.reduce((a, p) => a + p[k], 0);
    const capacity = runners.length + sum('capacity');
    const busySec = [...runners, ...pools].reduce((a, x) => a + x.day.busySec, 0);
    return {
      at: new Date(now).toISOString(),
      totals: {
        runners: capacity, online: online.length + sum('online'), starting: sum('starting'), busy: runners.filter((r) => r.status === 'busy').length + sum('busy'),
        jobs24h: real24h.length, succeeded24h: real24h.filter((j) => j.result === 'Succeeded').length, failed24h: real24h.filter((j) => j.result === 'Failed').length, light24h: day.length - real24h.length,
        utilization24h: capacity ? busySec / (capacity * 86_400) : null,
        sandboxes: hosts.reduce((a, h) => a + (fboxOf(h)?.live.length || 0), 0), sandboxHours24h: Math.round(hosts.reduce((a, h) => a + (fboxOf(h)?.day.hours || 0), 0) * 10) / 10,
        medianQueueSec24h: median(dq), p90QueueSec24h: pctile(dq, 0.9), queuedNow: queued.length, oldestQueuedAt: queued[0]?.createdAt || null,
      },
      hosts: hosts.map((h) => ({ id: h.id, label: regs[h.id]?.label || h.id, receivedAt: h.receivedAt, measuredAt: h.at, stale: now - Date.parse(h.receivedAt) > STALE_MS, reporter: h.reporter, python: h.python, sandboxes: fboxOf(h), ...h.host })).sort((a, b) => a.label.localeCompare(b.label)),
      runners,
      pools,
      queue: gh.queue ? { ...gh.queue, queued: whole ? gh.queue.queued : undefined, total: queued.length, jobs: whole ? queued : queued.slice(0, 50) } : null,
      // Jobs GitHub says started on one of our runners: a job among them has left the queue.
      startedJobs: whole ? Object.values(gh.runs).flatMap((e) => (e.jobs || []).filter((j) => j.startedAt && Number.isSafeInteger(j.id)).map((j) => j.id)) : undefined,
      workflows: workflows.slice(0, 40),
      daily,
      recent: (whole ? jobs.filter((j) => j.end && Date.parse(j.end) > now - DAY) : jobs.filter((j) => j.end)).sort((a, b) => b.end.localeCompare(a.end)).slice(0, whole ? 20_000 : 60)
        .map((j) => ({ ...j, durationSec: dur(j), url: j.url || (j.repo && j.runId ? `https://github.com/${j.repo}/actions/runs/${j.runId}` : null) })),
      github: { enabled: !!github, rate: gh.rate, enriched: Object.values(gh.runs).filter((e) => e.jobs).length },
      ...(admin ? { reporters: Object.entries(regs).map(([id, r]) => ({ id, label: r.label, createdAt: r.createdAt, lastSeen: hosts.find((h) => h.id === id)?.receivedAt || null })) } : {}),
    };
  }

  // Before sign-in: the same statistics without anything that identifies a
  // person, host or network location. Host and runner names (which carry
  // people's names), hostnames, paths, containers, errors, branches, links and
  // private repositories are replaced or left out.
  function publicSummary() {
    const s = summary();
    // The ledger knows a repository once one of its jobs has finished; GitHub says so for running jobs.
    const privateRepos = new Set([...allJobs().filter((j) => j.repo && j.visibility !== 'public'), ...[...runningJobs().values()].filter((j) => j.private)].map((j) => j.repo));
    const repo = (r) => (!r ? null : privateRepos.has(r) ? 'private repository' : r);
    const masked = (r, text) => (r && privateRepos.has(r) ? 'private workflow' : text);
    const isPrivate = (j) => j.private || privateRepos.has(j.repo);
    const shown = (j) => ({ name: j.name, repo: j.repo, workflow: j.workflow, start: j.start });
    const family = (os) => (/mac/i.test(os || '') ? 'macOS' : /ubuntu|debian|linux/i.test(os || '') ? 'Linux' : 'Runner');
    const hostLabel = new Map(), counts = {};
    for (const h of s.hosts) { const f = family(h.os); counts[f] = (counts[f] || 0) + 1; hostLabel.set(h.id, `${f} host ${counts[f]}`); }
    const runnerLabel = new Map();
    for (const [id, label] of hostLabel) {
      const mine = s.runners.filter((r) => r.host === id);
      mine.forEach((r, i) => runnerLabel.set(r.name, mine.length > 1 ? `${label} · runner ${i + 1}` : `${label} runner`));
    }
    const runnerOf = (name) => runnerLabel.get(name) || 'runner';
    const usage = (d) => (d && !d.error ? Object.fromEntries(['images', 'containers', 'volumes', 'buildCache'].map((k) => [k, d[k] ? { bytes: d[k].bytes, reclaimable: d[k].reclaimable } : null])) : null);
    return {
      public: true, at: s.at, totals: s.totals,
      hosts: s.hosts.map((h) => ({ id: hostLabel.get(h.id), label: hostLabel.get(h.id), receivedAt: h.receivedAt, stale: h.stale, os: h.os, arch: h.arch, cpus: h.cpus,
        load: h.load, memTotal: h.memTotal, memUsed: h.memUsed, uptimeSec: h.uptimeSec, disks: (h.disks || []).map((d) => ({ total: d.total, free: d.free })), docker: usage(h.docker),
        // What agents work on is nobody else's business: sizes and times only.
        sandboxes: h.sandboxes && { ...h.sandboxes, live: h.sandboxes.live.map(({ os, cpus, memoryMib, state, since }) => ({ os, cpus, memoryMib, state, since })) } })),
      runners: s.runners.map((r) => ({ host: hostLabel.get(r.host), hostLabel: hostLabel.get(r.host), name: runnerOf(r.name), status: r.status, stale: r.stale, receivedAt: r.receivedAt,
        kind: r.kind, version: r.version, day: r.day, hours: r.hours,
        job: r.job && (isPrivate(r.job) || r.job.visibility !== 'public' ? { name: null, repo: 'private repository', workflow: 'private workflow', start: r.job.start } : shown(r.job)) })),
      pools: s.pools.map((p) => ({ host: hostLabel.get(p.host), hostLabel: hostLabel.get(p.host), name: p.name, status: p.status, stale: p.stale, receivedAt: p.receivedAt, backend: p.backend, labels: p.labels,
        size: p.size, target: p.target, capacity: p.capacity, online: p.online, idle: p.idle, busy: p.busy, starting: p.starting, draining: p.draining, running: p.running.map((i) => ({ since: i.since, job: i.job && !isPrivate(i.job) ? shown(i.job) : null })), day: p.day, hours: p.hours })),
      queue: s.queue && { at: s.queue.at, jobs: s.queue.jobs.filter((j) => !privateRepos.has(j.repo)).map((j) => ({ id: j.id, repo: j.repo, workflow: j.workflow, name: j.name, labels: j.labels, createdAt: j.createdAt })) },
      workflows: s.workflows.map((w) => ({ ...w, repo: repo(w.repo), workflow: masked(w.repo, w.workflow) })),
      daily: s.daily,
      recent: s.recent.map((j) => ({ runnerName: j.pool ? `${hostLabel.get(j.host) || 'host'} · ${j.pool} pool` : runnerOf(j.runnerName), pool: j.pool, start: j.start, end: j.end, name: masked(j.repo, j.name), repo: repo(j.repo), workflow: masked(j.repo, j.workflow),
        result: j.result, durationSec: j.durationSec, queueSec: j.queueSec ?? null })),
      github: { enabled: s.github.enabled },
    };
  }

  // Runners our pools have now, as a lookup by runs-on label set: every pool whose labels include all
  // of them (GitHub matches labels case-insensitively), counted as the pool rows count them. Null
  // when no pool serves it.
  function poolCapacity() {
    const now = clock();
    const pools = list(dirs.hosts).filter((h) => now - Date.parse(h.receivedAt) <= STALE_MS).flatMap((h) => h.pools || [])
      .map((p) => ({ have: new Set((p.labels || []).map((l) => l.toLowerCase())), online: (p.idle || 0) + (p.busy || 0), starting: p.starting || 0, size: p.size || 0, draining: p.draining }));
    return (labels) => {
      const want = labels.map((l) => l.toLowerCase());
      const mine = want.length ? pools.filter((p) => want.every((l) => p.have.has(l))) : [];
      if (!mine.length) return null;
      return { runners: mine.reduce((a, p) => a + (p.draining ? p.online + p.starting : Math.max(p.size, p.online + p.starting)), 0), online: mine.reduce((a, p) => a + p.online, 0), pools: mine.length };
    };
  }

  // For the pools' own host priority: how fast each controller's host is (speeds(): 100 is typical) and the
  // share of its CPUs another build would get now. Rounded, and no more than that: the feed is public.
  function hostLoads(speeds = {}) {
    const now = clock(), out = new Map();
    for (const h of list(dirs.hosts)) {
      if (now - Date.parse(h.receivedAt) > STALE_MS) continue;
      for (const p of h.pools || []) if (p.controller) out.set(p.controller, { key: hostKey(p.controller), share: h.host?.cpus && h.host.load?.[1] != null ? Math.round(10 * Math.min(1, h.host.cpus / (h.host.load[1] + BUILD_CPUS))) / 10 : null, speed: speeds[p.controller] ?? null });
    }
    return [...out.values()];
  }

  // Hosts that no longer report and runners that are offline, without adding up any job. Signed out: numbered, not named.
  function fleet({ full = false } = {}) {
    const now = clock(), regs = reporters(), hosts = list(dirs.hosts), stale = [], offline = [];
    for (const [i, h] of hosts.entries()) {
      const label = full ? regs[h.id]?.label || h.id : `Runner host ${i + 1}`;
      if (now - Date.parse(h.receivedAt) > STALE_MS) { stale.push({ label, receivedAt: h.receivedAt }); continue; }
      for (const [n, r] of (h.runners || []).entries()) if (!r.listening && !r.error) offline.push({ name: full ? r.name : `Runner ${n + 1}`, host: label });
    }
    return { hosts: hosts.length, stale, offline };
  }

  return { addReporter, removeReporter, authenticate, ingest, summary, publicSummary, poolCapacity, hostLoads, fleet, tick, reporters, repos };
}
