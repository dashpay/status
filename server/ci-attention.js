// The list at the top of the CI overview: what is wrong with CI now, worst
// first, one entry per kind of problem with its few biggest cases.
//
// signals   ci-store.js signals() (null while the history cannot be read)
// queue     ci-queue.js summary()
// fleet     ci.js fleet()
// health    ci-store.js health() (null while the history cannot be read)
import { CACHE_LIMIT } from './ci-store.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SLOW_MS = 15 * MIN, VERY_SLOW_MS = 2 * HOUR;
const LINES = 4;
const RANK = { down: 0, warn: 1, info: 2 };

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export function lasted(ms) {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(m / 1440)} days`;
}
const usage = (x) => `/ci/usage?${new URLSearchParams(Object.fromEntries(Object.entries(x).filter(([, v]) => v)))}`;
const short = (repo) => repo.replace(/^[^/]+\//, '');
const named = (w) => `${short(w.repo)} · ${w.workflow || w.file.replace(/^.*\//, '')}`;

export function attention({ signals, queue, fleet, health, now }) {
  const items = [];
  const since = (t) => now - Date.parse(t);
  const add = (id, level, title, to, lines, detail = null) => items.push({ id, level, title, detail, to, lines: lines.slice(0, LINES), more: Math.max(0, lines.length - LINES) });

  // ---- waiting ----
  const slow = queue.labels.filter((g) => g.waiting && since(g.oldestWaitingAt) > SLOW_MS);
  const recordedLong = queue.since && since(queue.since) > DAY;
  const orphans = slow.filter((g) => !g.lastStartedAt && recordedLong);
  if (orphans.length) add('no-runner', 'down', `No runner takes ${plural(orphans.length, 'set', 'sets')} of labels that jobs ask for`, '/ci/live',
    orphans.map((g) => ({ text: g.labels.join(', ') || 'no labels', note: `${plural(g.waiting, 'job')}, oldest ${lasted(since(g.oldestWaitingAt))}` })), 'No job with these labels has started in the last 30 days. Check the spelling, and that a runner has them all.');
  for (const [hosted, id, title] of [[true, 'wait-hosted', 'GitHub-hosted runners'], [false, 'wait-own', 'other runners']]) {
    const mine = slow.filter((g) => g.hosted === hosted && !orphans.includes(g)).sort((a, b) => b.waiting - a.waiting);
    if (!mine.length) continue;
    const oldest = Math.max(...mine.map((g) => since(g.oldestWaitingAt))), running = queue.labels.filter((g) => g.hosted === hosted).reduce((a, g) => a + g.running, 0);
    add(id, oldest > VERY_SLOW_MS ? 'down' : 'warn', `${plural(mine.reduce((a, g) => a + g.waiting, 0), 'job waits', 'jobs wait')} for ${title}, the oldest for ${lasted(oldest)}`, '/ci/live',
      mine.map((g) => ({ text: g.labels.join(', '), note: `${g.waiting} waiting, ${g.running} running`, to: usage({ labels: g.key, by: 'file', window: '24h' }) })),
      hosted ? `${plural(running, 'job runs', 'jobs run')} on them now. They share one limit on jobs at a time across the whole organisation.` : null);
  }
  if (queue.totals.stuck) add('stuck', 'info', `${plural(queue.totals.stuck, 'run has', 'runs have')} been queued for over a day and will not start`, '/ci/live', [], 'Cancel them from their pages on GitHub.');

  // ---- runner hosts ----
  if (fleet.stale.length) add('hosts', 'down', `${plural(fleet.stale.length, 'runner host has', 'runner hosts have')} stopped reporting`, '/ci', fleet.stale.map((h) => ({ text: h.label, note: `last report ${lasted(since(h.receivedAt))} ago` })));
  if (fleet.offline.length) add('runners', 'warn', `${plural(fleet.offline.length, 'self-hosted runner is', 'self-hosted runners are')} offline`, '/ci', fleet.offline.map((r) => ({ text: r.name, note: r.host })));

  // ---- failures ----
  if (signals) {
    const failing = [...signals.branches].sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt));
    if (failing.length) add('branch', 'down', `${plural(failing.length, 'workflow fails', 'workflows fail')} on the default branch`, '/ci/failures',
      failing.map((b) => ({ text: named(b), note: `${b.failures === 1 ? 'last run' : `last ${b.failures} runs`}${b.branch ? ` on ${b.branch}` : ''}${b.failures > 1 ? `, since ${b.since.slice(0, 10)}` : ''}`, to: usage({ repo: b.repo, file: b.file, by: 'job' }), url: b.url })));
    if (signals.notStarted.length) add('not-started', 'warn', `${plural(signals.notStarted.reduce((a, b) => a + b.runs, 0), 'run')} could not start in the last 24 hours`, '/ci/failures',
      signals.notStarted.map((b) => ({ text: named(b), note: `${plural(b.runs, 'run')} on ${b.event}`, url: b.url })), 'GitHub refused the workflow before it had a job: an error in the file, or a reusable workflow it may not use.');
    if (signals.late.length) add('schedule', 'warn', `${plural(signals.late.length, 'scheduled workflow has', 'scheduled workflows have')} stopped running`, '/ci/workflows',
      signals.late.map((w) => ({ text: named(w), note: `last ran ${lasted(since(w.lastAt))} ago, usually every ${lasted(w.everySec * 1000)}`, to: usage({ repo: w.repo, file: w.file, by: 'job', window: '30d' }) })));
    if (signals.failingMore.length) add('failing-more', 'warn', `${plural(signals.failingMore.length, 'workflow fails', 'workflows fail')} more than usual`, '/ci/failures',
      signals.failingMore.map((w) => ({ text: named(w), note: `${Math.round(w.rate * 100)}% of jobs in 24 h, was ${Math.round(w.was * 100)}%`, to: usage({ repo: w.repo, file: w.file, by: 'job', window: '24h' }) })));
    if (signals.slower.length) add('slower', 'info', `${plural(signals.slower.length, 'job takes', 'jobs take')} longer than the week before`, '/ci/usage?by=job',
      [...signals.slower].sort((a, b) => (b.toSec - b.fromSec) * b.jobs - (a.toSec - a.fromSec) * a.jobs).map((j) => ({ text: `${named(j)} · ${j.job}`, note: `median ${lasted(j.fromSec * 1000)} → ${lasted(j.toSec * 1000)}`, to: usage({ repo: j.repo, file: j.file, job: j.job, by: 'job', window: '30d' }) })));
    const full = signals.caches.filter((c) => c.bytes >= 0.95 * CACHE_LIMIT);
    if (full.length) add('cache', 'info', `${plural(full.length, 'repository has', 'repositories have')} a full Actions cache`, '/ci/workflows#caches',
      full.map((c) => ({ text: short(c.repo), note: `${(c.bytes / 2 ** 30).toFixed(1)} GB in ${plural(c.count, 'entry', 'entries')}` })), 'Past 10 GB GitHub drops the entries used least recently, so jobs may find theirs gone.');
  }

  // ---- this page's own sources ----
  const own = [];
  if (queue.configured.webhook && queue.lastEventAt && since(queue.lastEventAt) > HOUR) own.push({ text: 'No job event from GitHub', note: `for ${lasted(since(queue.lastEventAt))}` });
  if (queue.configured.sweep && queue.sweep?.goodAt && since(queue.sweep.goodAt) > 90 * MIN) own.push({ text: 'The queue was not checked against GitHub', note: `for ${lasted(since(queue.sweep.goodAt))}` });
  if (!signals) own.push({ text: 'The CI history cannot be read', note: 'usage and failures are missing' });
  // Waiting for the hourly budget is normal, and never takes longer than an hour.
  else if (health?.sync && since(health.sync.goodAt) > 90 * MIN) own.push({ text: 'Runs are not being read from GitHub', note: `for ${lasted(since(health.sync.goodAt))}` });
  if (own.length) add('sources', 'warn', 'This page may be out of date', '/ci/live', own);
  return items.sort((a, b) => RANK[a.level] - RANK[b.level]);
}
