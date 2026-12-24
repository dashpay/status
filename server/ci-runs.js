// Fills the CI store (ci-store.js) with what the job webhook does not say:
// which workflow file a run came from, what triggered it and by whom, how it
// ended, runs that never got a job, the workflow files of every repository and
// the size of its caches. Read from GitHub's REST API a little every minute.
//
// The requests come out of the same hourly budget as the queue's sweep
// (ci-queue.js) and the runner page (ci.js). New runs are read while FLOOR
// requests are left, which is above where the sweep stops, so that the sweep goes
// first; older history only while the others would not miss them.
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const FLOOR = 1800;
const BACKFILL_DAYS = 14;
// How often a repository's new runs are read: busy ones, quiet ones, and ones without a push for 60 days.
const EVERY = { busy: 5 * MIN, quiet: HOUR, idle: DAY };
const INVENTORY_MS = 12 * HOUR, CACHE_MS = HOUR;
// Per tick (a minute).
const MAX_REPOS = 12, MAX_OPEN = 20, MAX_SIDE = 8, MAX_JOB_READS = 20, MAX_BACK_PAGES = 10;
const RETRY_MS = 15 * MIN, GIVE_UP = 3, IN_A_ROW = 5;
const MAX_LIST_PAGES = 20;
const PAGES = 10; // GitHub lists at most 1000 runs for one query

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function createRunSync({ store, api, org, scope = 'public', clock = Date.now, log = () => {} }) {
  const { sql, meta, setMeta } = store;
  // Older history may use what the sweep and the runner page will not need before the hour is over.
  const spare = () => { const r = api.rate(); return !r || r.reset * 1000 <= clock() || r.remaining > 1800 + 2500 * Math.min(1, (r.reset * 1000 - clock()) / HOUR); };

  // One repository or run that GitHub will not answer for must not keep the
  // others from their turn: it is left alone for a while. When GitHub refuses
  // the credentials, or several in a row fail, it is not about any one of them:
  // the tick ends, and nothing is held against those.
  const failed = new Map(); // what -> { at, n }
  let error = null, row = [];
  const resting = (what) => clock() - (failed.get(what)?.at ?? -Infinity) < RETRY_MS;
  async function attempt(what, fn) {
    if (resting(what)) return false;
    try { await fn(); failed.delete(what); row = []; return true; } catch (e) {
      if (e.stop) throw e;
      error = e.message;
      row.push(what);
      if (row.length >= IN_A_ROW) { for (const w of row) failed.delete(w); throw Object.assign(e, { stop: true }); }
      failed.set(what, { at: clock(), n: (failed.get(what)?.n || 0) + 1 });
      return false;
    }
  }

  // Runs created in [from, to], newest first. `until` is how far back the
  // reading got: `from` when all of them were read.
  async function readRuns(repo, from, to, maxPages) {
    let end = to, page = 1, oldest = to;
    for (let n = 0; n < maxPages; n++) {
      const v = await api.get(`/repos/${repo.full_name}/actions/runs?created=${iso(from)}..${iso(end)}&per_page=100&page=${page}`, { floor: FLOOR, missing: { workflow_runs: [] } });
      const list = v.workflow_runs || [];
      store.addRuns(list, repo);
      if (list.length < 100) return { until: from, pages: n + 1 };
      oldest = Date.parse(list[list.length - 1].created_at);
      if (page < PAGES) page++;
      else { page = 1; end = oldest < end ? oldest : end - 1000; }
    }
    return { until: oldest, pages: maxPages };
  }

  // A whole list. With `key` it is in that field of the answer, and a repository or run that is gone has none.
  async function readList(path, key) {
    const all = [];
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const v = await api.get(`${path}per_page=100&page=${page}`, { floor: FLOOR, missing: key && {} });
      const list = key ? v[key] || [] : v;
      all.push(...list);
      if (list.length < 100) return all;
    }
    // Half a list must not pass for a whole one: what is missing in it would count as gone.
    throw new Error(`more than ${MAX_LIST_PAGES} pages for ${path.split('?')[0]}`);
  }

  const repos = () => sql('SELECT name, priv, pushed FROM repo WHERE archived = 0').all().filter((r) => scope === 'all' || !r.priv).map((r) => ({ full_name: r.name, private: !!r.priv, pushed: (r.pushed || 0) * 1000 }));

  async function readRepos() {
    const last = meta('repos');
    if (last && clock() - last < HOUR) return;
    store.setRepos(await readList(`/orgs/${org}/repos?type=${scope}&`));
    setMeta('repos', clock());
  }

  const lastJobs = () => new Map(sql('SELECT repo, max(e) AS e FROM job WHERE e >= ? GROUP BY repo').all(Math.floor((clock() - HOUR) / 1000)).map((r) => [store.str(r.repo), r.e * 1000]));
  async function readNew(list) {
    const now = clock(), jobs = lastJobs();
    const due = list.map((r) => {
      const at = meta(`runs:${r.full_name}`);
      const busy = now - (jobs.get(r.full_name) || 0) < 20 * MIN || now - r.pushed < 20 * MIN;
      return { r, at, wait: (at ? Date.parse(at) : 0) + (busy ? EVERY.busy : now - r.pushed < 60 * DAY ? EVERY.quiet : EVERY.idle) - now };
    }).filter((d) => d.wait <= 0 && !resting(`runs ${d.r.full_name}`)).sort((a, b) => a.wait - b.wait).slice(0, MAX_REPOS);
    for (const { r, at } of due) await attempt(`runs ${r.full_name}`, async () => {
      // From the oldest run of the last hours that had not ended, or from the last reading.
      const last = at ? Date.parse(at) : now - HOUR;
      const open = sql("SELECT min(created) AS t FROM run WHERE repo = ? AND status <> 'completed' AND created >= ?").get(store.idOf(r.full_name), Math.floor((now - 3 * HOUR) / 1000)).t;
      const from = Math.max(now - BACKFILL_DAYS * DAY, Math.min(last - 5 * MIN, open ? open * 1000 : Infinity));
      const { until } = await readRuns(r, from, now + MIN, 60);
      // Cut short: the rest is older history, read when there is room.
      const back = meta(`back:${r.full_name}`);
      if (!back || until > from) setMeta(`back:${r.full_name}`, { at: Math.max(until, back?.at || 0), floor: back?.floor ?? now - BACKFILL_DAYS * DAY });
      setMeta(`runs:${r.full_name}`, iso(now));
    });
  }

  // Runs that take longer than the listing above looks back.
  async function readOpen() {
    const now = clock();
    const rows = sql(`SELECT id, repo, priv FROM run WHERE status <> 'completed' AND created < ? AND created >= ? AND checked < ? ORDER BY checked LIMIT ${MAX_OPEN}`)
      .all(Math.floor((now - 3 * HOUR) / 1000), Math.floor((now - 35 * DAY) / 1000), Math.floor((now - 15 * MIN) / 1000));
    for (const row of rows) {
      const repo = { full_name: store.str(row.repo), private: !!row.priv };
      if (repo.private && scope !== 'all') { sql('UPDATE run SET checked = ? WHERE id = ?').run(Math.floor(now / 1000), row.id); continue; }
      const ok = await attempt(`run ${row.id}`, async () => {
        const r = await api.get(`/repos/${repo.full_name}/actions/runs/${row.id}`, { floor: FLOOR, missing: null });
        if (r) store.addRun(r, repo); else sql('DELETE FROM run WHERE id = ?').run(row.id); // deleted on GitHub
      });
      if (!ok) sql('UPDATE run SET checked = ? WHERE id = ?').run(Math.floor(now / 1000), row.id);
    }
  }

  async function readSide(list) {
    const now = clock();
    const due = (key, ms) => list.filter((r) => !resting(`${key} ${r.full_name}`) && now - (meta(`${key}:${r.full_name}`) || 0) >= (now - r.pushed < 60 * DAY ? ms : 7 * DAY)).slice(0, MAX_SIDE);
    for (const r of due('files', INVENTORY_MS)) await attempt(`files ${r.full_name}`, async () => {
      store.setWorkflows(r.full_name, await readList(`/repos/${r.full_name}/actions/workflows?`, 'workflows'));
      setMeta(`files:${r.full_name}`, now);
    });
    for (const r of due('cache', CACHE_MS)) await attempt(`cache ${r.full_name}`, async () => {
      const v = await api.get(`/repos/${r.full_name}/actions/cache/usage`, { floor: FLOOR, missing: {} });
      if (Number.isFinite(v.active_caches_size_in_bytes)) store.setCache(r.full_name, v.active_caches_size_in_bytes, v.active_caches_count || 0);
      setMeta(`cache:${r.full_name}`, now);
    });
  }

  async function readBack(list) {
    let pages = MAX_BACK_PAGES;
    for (const r of [...list].sort((a, b) => b.pushed - a.pushed)) {
      const back = meta(`back:${r.full_name}`);
      if (!back || back.at <= back.floor || resting(`back ${r.full_name}`)) continue;
      if (pages <= 0 || !spare()) return;
      const ok = await attempt(`back ${r.full_name}`, async () => {
        const got = await readRuns(r, Math.max(back.floor, back.at - DAY), back.at, pages);
        pages -= got.pages;
        setMeta(`back:${r.full_name}`, { ...back, at: got.until });
      });
      if (!ok) pages--;
    }
  }

  // Finished runs with no finished job here: their deliveries were lost, or they
  // ended before jobs were recorded with their run. Newest first.
  async function readJobs() {
    const before = Math.floor((clock() - 10 * MIN) / 1000);
    const rows = sql(`SELECT id, repo, priv, wf, branch, c, attempt FROM run WHERE jobs = 0 AND status = 'completed' AND updated < ? ${scope === 'all' ? '' : 'AND priv = 0'} ORDER BY created DESC LIMIT 400`).all(before);
    // Of the attempt that was looked at: the run may have been started again meanwhile.
    const done = (r) => sql('UPDATE run SET jobs = 1 WHERE id = ? AND attempt = ?').run(r.id, r.attempt);
    let left = MAX_JOB_READS;
    for (const row of rows) {
      const n = sql('SELECT count(*) AS n, count(c) AS known FROM job WHERE run = ? AND attempt >= ?').get(row.id, row.attempt);
      const empty = ['skipped', 'startup_failure', 'action_required'].includes(store.str(row.c));
      if (empty || (n.n > 0 && n.known === n.n) ) { done(row); continue; }
      const what = `jobs ${row.id}`;
      if ((failed.get(what)?.n || 0) >= GIVE_UP) { failed.delete(what); done(row); continue; }
      if (resting(what)) continue;
      if (left <= 0 || !spare()) return;
      left--;
      await attempt(what, () => readJobsOf(row, done));
    }
  }
  async function readJobsOf(row, done) {
    const repo = store.str(row.repo), all = await readList(`/repos/${repo}/actions/runs/${row.id}/jobs?filter=all&`, 'jobs');
    store.addJobs(all.filter((j) => j.status === 'completed').map((j) => ({
      id: j.id, runId: row.id, attempt: j.run_attempt, repo, private: !!row.priv, workflow: j.workflow_name || store.str(row.wf), name: j.name, labels: j.labels || [], branch: j.head_branch || store.str(row.branch), createdAt: j.created_at,
      // GitHub gives a job cancelled while queued its creation time as started_at, and no runner.
      queuedAt: j.runner_name && Date.parse(j.started_at) - Date.parse(j.created_at) <= DAY ? j.created_at : null, startedAt: j.started_at, completedAt: j.completed_at,
      conclusion: j.conclusion, runner: j.runner_name, runnerGroup: j.runner_group_name, ran: !!j.runner_name,
      steps: (j.steps || []).map((s) => ({ name: s.name, conclusion: s.conclusion, startedAt: s.started_at, completedAt: s.completed_at })),
    })));
    done(row);
  }

  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    error = null; row = [];
    let stopped = false;
    try {
      await readRepos();
      const list = repos();
      for (const part of [() => readNew(list), readOpen, () => readSide(list), () => readBack(list), readJobs]) {
        try { await part(); } catch (e) { error = e.message; if (e.stop) { stopped = true; break; } }
      }
    } catch (e) { error = e.message; stopped = true; } finally { ticking = false; }
    const last = meta('sync'), now = iso(clock());
    if (error && error !== last?.error) log('ci runs:', error);
    setMeta('sync', { at: now, goodAt: stopped && last ? last.goodAt : now, error, rate: api.rate() });
  }
  return { tick };
}
