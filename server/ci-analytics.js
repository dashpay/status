// The web server's side of the CI store: writes are passed on, questions are
// answered by the worker thread and remembered for a while.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { MEMBER_DIMENSIONS, dimensionOf, modeOf, sortOf, windowOf } from './ci-store.js';

// A wider window changes less from one minute to the next, and costs more to add up.
const TTL = { '24h': 30_000, '7d': 60_000, '30d': 120_000, '90d': 300_000 };
// Questions in hand at once; visitors may take only some of the places. One view of the overview asks six.
const MAX_WAITING = 24, MAX_VISITORS = 16, MAX_KEPT = 200;
const RESTART_MS = 30_000, ANSWER_MS = 60_000;
const HEAP_MB = 224;
const SPEEDS_MS = 3 * 3_600_000;

export function createCiAnalytics({ dataDir, org = 'dashpay', token = null, github = null, clock = Date.now, log = () => {} }) {
  const waiting = new Map(), kept = new Map();
  let worker = null, failedAt = 0, seq = 0, closed = false;
  function thread() {
    if (worker || closed) return worker;
    if (failedAt && Date.now() - failedAt < RESTART_MS) return null;
    const w = new Worker(new URL('./ci-store-worker.js', import.meta.url), {
      workerData: { path: join(dataDir, 'ci', 'ci.sqlite'), historyPath: join(dataDir, 'ci', 'org-queue-history.jsonl'), org, token, github },
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
    });
    w.unref();
    w.on('message', (m) => {
      if (m.log) return log(...m.log);
      if (m.hidden) { for (const [k, e] of kept) if (!e.full) kept.delete(k); return; }
      const p = waiting.get(m.id);
      if (!p) return;
      waiting.delete(m.id);
      if (m.error) p.reject(new Error('The CI history could not be read')); else p.resolve(m.value);
    });
    w.on('error', (e) => log('ci store thread:', e.message));
    // Whatever ended it, the console goes on; the next use after a pause starts it again.
    w.on('exit', () => {
      if (worker !== w) return;
      worker = null; failedAt = Date.now();
      for (const p of waiting.values()) p.reject(unavailable());
      waiting.clear();
    });
    return worker = w;
  }
  const unavailable = () => Object.assign(new Error('CI history is not available right now; try again in a minute'), { status: 503 });
  const write = (name, ...args) => { thread()?.postMessage({ write: name, args }); };
  function ask(name, args) {
    const w = thread();
    if (!w) return Promise.reject(unavailable());
    const visitors = [...waiting.values()].filter((p) => !p.full).length;
    if (waiting.size >= MAX_WAITING || (!args.full && visitors >= MAX_VISITORS)) return Promise.reject(Object.assign(new Error('Too many CI reports are being prepared; try again in a moment'), { status: 503 }));
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // Given up on, it keeps its place: the thread still works on it.
      const t = setTimeout(() => reject(unavailable()), ANSWER_MS);
      t.unref();
      const settle = (f) => (v) => { clearTimeout(t); f(v); };
      waiting.set(id, { full: !!args.full, resolve: settle(resolve), reject: settle(reject) });
      w.postMessage({ id, ask: name, args });
    });
  }
  // `active` (the jobs running and waiting now) goes with the question but is not part of what makes it the same question.
  // What the store would fall back to is put in first, or every misspelt value would be a question of its own.
  const FITTING = { usage: ({ full, by, sort }) => ({ by: dimensionOf(by, full), sort: sortOf(sort) }), jobs: ({ mode }) => ({ mode: modeOf(mode) }) };
  const plain = (name, { full, window, filters = {}, ...rest }) => ({ full, window: windowOf(window), filters: full ? filters : Object.fromEntries(Object.entries(filters).filter(([k]) => !MEMBER_DIMENSIONS.has(k))), ...FITTING[name]?.({ full, ...rest }) });
  function query(name, asked, active) {
    const args = plain(name, asked);
    const key = JSON.stringify([name, args]), hit = kept.get(key);
    if (hit && clock() - hit.at < hit.ttl) return hit.value;
    const value = ask(name, active ? { ...args, active } : args);
    const entry = { full: !!args.full, at: clock(), ttl: TTL[args.window], value };
    kept.delete(key); kept.set(key, entry);
    for (const k of kept.keys()) { if (kept.size <= MAX_KEPT) break; kept.delete(k); }
    value.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
    return value;
  }
  // Host speeds move slowly and are read from a feed that hosts ask for every few seconds:
  // answered at once with what is known, and worked out again every few hours.
  let speeds = {}, speedsAt = 0;
  function hostSpeeds() {
    if (clock() - speedsAt > SPEEDS_MS) {
      speedsAt = clock();
      ask('speeds', { full: true }).then((v) => { speeds = v; }, () => { speedsAt = clock() - SPEEDS_MS + 300_000; });
    }
    return speeds;
  }
  return {
    start: thread, query, hostSpeeds,
    addJob: (job) => write('addJobs', [job]),
    addRun: (run, repo) => write('addRuns', [run], repo),
    close: () => { closed = true; worker?.postMessage({ close: true }); },
  };
}
