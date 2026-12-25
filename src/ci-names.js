// Names, addresses and small sums shared by the CI pages.
import { useEffect, useState } from 'react';
import { navigate, useResource, useRoute, useSession } from './lib.js';
import { SERIES } from './viz.js';

export const WINDOWS = ['24h', '7d', '30d', '90d'];
export const WINDOW_LABEL = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
export const DIMENSION = {
  repo: 'Repository', file: 'Workflow file', job: 'Job', labels: 'Runner labels', provider: 'Runner type', group: 'Runner group', event: 'Trigger',
  result: 'Result', runner: 'Runner', branch: 'Branch', actor: 'Started by',
};
// Shown as a warning: a wait longer than this, and more failed jobs than this share.
export const SLOW_SEC = 15 * 60, OFTEN = 0.2;
// What a row opens into: a repository's files, a file's jobs, and so on.
const INTO = { repo: 'file', file: 'job', job: 'event', provider: 'labels' };
const FILTERS = Object.keys(DIMENSION);

export const shortRepo = (r) => (r || '').replace(/^dashpay\//, '');
export const fileName = (f) => (!f ? '—' : f.startsWith('workflow:') ? f.slice(9) : f.replace(/^\.github\/workflows\//, ''));
export const labelList = (k) => { try { const l = JSON.parse(k); return Array.isArray(l) && l.every((x) => typeof x === 'string') ? l : [k]; } catch { return [k]; } };
export const nameOf = (dim, v) => (dim === 'repo' ? shortRepo(v) : dim === 'file' ? fileName(v) : dim === 'labels' ? labelList(v).join(', ') || 'no labels' : v);
export const hours = (sec) => { const h = (sec || 0) / 3600; return h >= 100 ? Math.round(h).toLocaleString('en-US') : h === 0 ? '0' : h >= 0.1 ? h.toFixed(1) : '<0.1'; };
export const share = (v) => (v == null ? '—' : v > 0 && v < 0.01 ? '<1%' : `${Math.round(v * 100)}%`);

export const query = (o) => { const q = new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString(); return q ? `?${q}` : ''; };
export const usageLink = (o) => `/ci/usage${query(o)}`;
// The link a row of a breakdown opens: its own values become filters.
export function drill(row, by, params) {
  const own = by === 'job' ? { repo: row.repo, file: row.file, job: row.job } : by === 'file' ? { repo: row.repo, file: row.file } : by === 'branch' ? { repo: row.repo, branch: row.branch } : { [by]: row[by] };
  const next = { ...params, ...own }, into = INTO[by] || 'file';
  return usageLink({ ...next, by: next[into] ? (next.file ? 'job' : 'file') : into, sort: undefined });
}

// A whole row opens what its link does; a click on a link in it is the link's own.
export const openRow = (to) => (e) => { if (!e.target.closest('a')) navigate(to); };

// The page's state lives in its address, so a view can be linked to.
export function useParams() {
  const route = useRoute(), [path, search = ''] = route.split('?');
  const all = Object.fromEntries(new URLSearchParams(search));
  const filters = Object.fromEntries(FILTERS.filter((k) => all[k]).map((k) => [k, all[k]]));
  const set = (patch) => navigate(path + query({ ...all, ...patch }), { keepScroll: true });
  return { all, filters, window: WINDOWS.includes(all.window) ? all.window : '7d', set };
}

// A CI report, asked for again every minute. While a new question is being
// answered the last answer stays (`stale`), so nothing on the page jumps.
export function useReport(name, params = {}) {
  const session = useSession();
  const as = session.user?.id || 'public';
  const { data, error, reload } = useResource(session.loaded ? `/api/ci/${name}${query({ ...params, as })}` : null);
  // Only for the account it was given to: what a member saw is gone once they sign out.
  const [kept, setKept] = useState(null);
  if (data && data !== kept?.data) setKept({ as, data });
  const last = kept?.as === as ? kept.data : null;
  useEffect(() => { const t = setInterval(reload, 60_000); return () => clearInterval(t); }, [reload]);
  // An answer to an earlier question never stands in for one that failed.
  return { data: data || (error ? null : last), stale: !data && !error && !!last, error: data ? null : error };
}

// A series keeps its colour while the page is open, whatever its rank becomes.
const colours = new Map();
export function coloursFor(dim, keys) {
  if (!colours.has(dim)) colours.set(dim, new Map());
  const mine = colours.get(dim), used = new Set(keys.map((k) => mine.get(k)).filter((c) => c != null));
  const out = new Map(), taken = new Set();
  for (const k of keys) if (mine.has(k) && !taken.has(mine.get(k))) { out.set(k, mine.get(k)); taken.add(mine.get(k)); }
  for (const k of keys) {
    if (out.has(k)) continue;
    const c = SERIES.find((x) => !used.has(x) && !taken.has(x)) || SERIES.find((x) => !taken.has(x));
    out.set(k, c); taken.add(c); mine.set(k, c);
  }
  return out;
}
