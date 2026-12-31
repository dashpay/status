// Runs the CI store and its GitHub sync on a thread of their own. Messages:
//   { write: 'addJobs' | 'addRuns', args }     no answer
//   { id, ask: <query>, args }                  -> { id, value } or { id, error }
//   { close: true }                             after everything sent before it
import { parentPort, workerData } from 'node:worker_threads';
import { createGithubApi } from './ci-github.js';
import { createCiStore } from './ci-store.js';
import { createRunSync } from './ci-runs.js';

const QUERIES = new Set(['usage', 'jobs', 'steps', 'failures', 'workflows', 'caches', 'signals', 'health', 'speeds']);
const log = (...a) => parentPort.postMessage({ log: a.map(String) });
const { path, historyPath, org, token, github } = workerData;
// What visitors were told before is thrown away when a repository turns private.
const store = createCiStore({ path, historyPath, log, onHidden: () => parentPort.postMessage({ hidden: true }) });
const tidy = () => { try { store.tidy(); } catch (e) { log('ci store tidy:', e.message); } };
setTimeout(tidy, 60_000).unref();
setInterval(tidy, 3_600_000).unref();
let timer = null;
if (token || github) {
  const sync = createRunSync({ store, org, scope: token ? 'all' : 'public', api: createGithubApi({ token, github }), log });
  timer = setInterval(sync.tick, 60_000);
  setTimeout(sync.tick, 5_000).unref();
}
parentPort.on('message', (m) => {
  if (m.close) { clearInterval(timer); store.close(); process.exit(0); }
  if (m.write) { try { store[m.write](...m.args); } catch (e) { log('ci store write:', e.message); } return; }
  try {
    if (!QUERIES.has(m.ask)) throw new Error('unknown query');
    parentPort.postMessage({ id: m.id, value: store[m.ask](m.args) });
  } catch (e) { log('ci store query:', e.message); parentPort.postMessage({ id: m.id, error: e.message }); }
});
