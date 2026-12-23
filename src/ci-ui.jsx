// What the CI pages share: the header with its tabs, the window picker, the
// charts over time and the table of a breakdown.
import { useState } from 'react';
import { ago, clock, num, secs, useRoute, useSession } from './lib.js';
import { Err, Link } from './ui.jsx';
import { Columns, Legend, Lines, Spark, TipRow } from './charts.jsx';
import { DIMENSION, OFTEN, SLOW_SEC, WINDOWS, WINDOW_LABEL, coloursFor, drill, fileName, hours, labelList, nameOf, openRow, share, shortRepo } from './ci-names.js';
import { REST, SEQ, SERIES } from './viz.js';

const TABS = [['/ci/queue', 'Overview'], ['/ci/usage', 'Usage'], ['/ci/workflows', 'Workflows'], ['/ci/failures', 'Failures'], ['/ci/live', 'Live queue'], ['/ci', 'Runners']];

export function CiTabs() {
  const path = useRoute().split('?')[0].replace(/\/$/, '');
  return (
    <nav aria-label="CI pages" className="basis-full lg:basis-auto lg:ml-auto flex gap-1 overflow-x-auto">
      {TABS.map(([to, label]) => <Link key={to} to={to} aria-current={path === to ? 'page' : undefined} className={`btn whitespace-nowrap ${path === to ? '!border-accent' : ''}`}>{label}</Link>)}
    </nav>
  );
}

export function CiHeader({ title, children, isPublic }) {
  const session = useSession();
  return (
    <>
      <div className="mt-5 flex flex-wrap items-baseline gap-x-3 gap-y-2">
        <h1 className="text-[16px] font-semibold">{title}</h1>
        <span className="text-dim text-[12px]">{children}</span>
        <CiTabs />
      </div>
      {isPublic && <div className="mt-2 text-[12px] text-dim">Public view: public repositories only, without branches, people, runner names or links. {session.user ? 'Your account has no access to more.' : 'Sign in for the rest.'}</div>}
    </>
  );
}

export function Choice({ label, value, options, onChange }) {
  return (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} type="button" aria-pressed={v === value} className={`btn !py-0.5 !text-[11.5px] ${v === value ? '!border-accent' : ''}`} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}
export const WindowPicker = ({ value, onChange }) => <Choice label="Time window" value={value} options={WINDOWS.map((w) => [w, w])} onChange={onChange} />;

// A report that is loading for the first time keeps its place.
export function Report({ report, height = 220, children }) {
  if (!report.data) return <div className="panel p-4 text-dim" style={{ minHeight: height }}>{report.error ? <Err error={report.error} /> : 'Loading…'}</div>;
  return <div className={report.stale ? 'opacity-60 transition-opacity' : 'transition-opacity'}>{children(report.data)}</div>;
}

export function Change({ now, before, window }) {
  if (before == null || !before || now == null) return null;
  const v = (now - before) / before;
  return <span title={`${WINDOW_LABEL[window]} before that`}>{Math.abs(v) < 0.005 ? '±0%' : `${v > 0 ? '+' : '−'}${Math.round(Math.abs(v) * 100)}%`} vs previous {window}</span>;
}

// Recording started inside the window: the sums cover less than they say.
export function Coverage({ data }) {
  if (Date.parse(data.recordedFrom) <= Date.parse(data.from)) return null;
  return <div className="mt-2 text-[12px] text-dim">Recorded since {clock(data.recordedFrom)}: the figures cover {ago(data.recordedFrom, Date.parse(data.at))} of the {WINDOW_LABEL[data.window]}.</div>;
}

const when = (data) => (b) => (data.bucketSec < 86_400 && data.window === '24h' ? b.at.slice(11, 16) : b.at.slice(5, 10));
const period = (data, b) => { const h = data.bucketSec / 3600; return `${b.at.slice(0, 10)}${h < 24 ? ` ${b.at.slice(11, 16)}Z` : ''} · ${h < 24 ? `${h} h` : `${h / 24} d`}`; };
const RESULTS = [{ key: 'success', label: 'Succeeded', color: SERIES[0] }, { key: 'failure', label: 'Failed', color: SERIES[1] }, { key: 'cancelled', label: 'Cancelled or unknown', color: REST }];
const LOAD = [{ key: 'running', label: 'Running', color: SERIES[0] }, { key: 'waiting', label: 'Waiting for a runner', color: SERIES[1] }];
const WAIT = [{ key: 'p90WaitSec', label: '90% of jobs waited less than this', color: SERIES[0] }];
const TOP = 5;

// The usage report over time: runner hours by group, jobs by result, or how many ran and waited at once.
export function UsageChart({ data, metric, bind, within = {}, height = 170 }) {
  const x = when(data), rows = data.timeline;
  const not = (b, body) => <><div className="text-dim mb-0.5">{period(data, b)}</div>{b.recorded ? body : <div className="text-dim">not recorded</div>}</>;
  if (metric === 'load' || metric === 'wait') {
    const series = metric === 'load' ? LOAD : WAIT, text = metric === 'load' ? (v) => v.toFixed(1) : (v) => secs(v);
    return (
      <div>
        <div className="mb-2"><Legend series={series} /></div>
        <Lines rows={rows.map((b) => (b.recorded ? b : { ...b, running: null, waiting: null, p90WaitSec: null }))} series={series} bind={bind} xLabel={x} height={height} format={metric === 'load' ? undefined : secs}
          tip={(b) => not(b, series.map((s) => <TipRow key={s.key} color={s.color} value={b[s.key] == null ? '—' : text(b[s.key])} label={metric === 'load' ? `${s.label.toLowerCase()}, on average` : 'p90 wait'} />))} />
      </div>
    );
  }
  if (metric === 'jobs') return (
    <div>
      <div className="mb-2"><Legend series={RESULTS} /></div>
      <Columns rows={rows} series={RESULTS} bind={bind} xLabel={x} height={height} tip={(b) => not(b, [...RESULTS].reverse().map((s) => <TipRow key={s.key} color={s.color} value={num(b[s.key])} label={s.label.toLowerCase()} />))} />
    </div>
  );
  const top = [...data.rows].sort((a, b) => b.runnerSec - a.runnerSec).slice(0, TOP).filter((r) => r.runnerSec > 0), keys = top.map((r) => rowKey(r, data.by)), colour = coloursFor(data.by, keys);
  const series = top.map((r, i) => ({ key: `g${i}`, label: rowTitle(r, data.by, within), color: colour.get(keys[i]) }));
  const points = rows.map((b, i) => {
    const named = Object.fromEntries(top.map((r, n) => [`g${n}`, r.series[i] / 3600]));
    return { ...b, ...named, rest: Math.max(0, b.runnerSec / 3600 - Object.values(named).reduce((a, v) => a + v, 0)) };
  });
  if (data.groups > top.length) series.push({ key: 'rest', label: 'Everything else', color: REST });
  return (
    <div>
      <div className="mb-2 min-h-[18px]"><Legend series={series} /></div>
      <Columns rows={points} series={series} bind={bind} xLabel={x} height={height} format={(v) => `${v.toLocaleString('en-US', { maximumFractionDigits: 1 })} h`}
        tip={(b) => not(b, <>{[...series].reverse().map((s) => <TipRow key={s.key} color={s.color} value={`${hours(b[s.key] * 3600)} h`} label={s.label} />)}<TipRow value={`${hours(b.runnerSec)} h`} label="in all" /></>)} />
    </div>
  );
}

const rowKey = (r, by) => (by === 'job' ? `${r.repo}|${r.file}|${r.job}` : by === 'file' ? `${r.repo}|${r.file}` : by === 'branch' ? `${r.repo}|${r.branch}` : r[by]);
// `within`: the filters in force. What they already say is not repeated in every row.
const rowTitle = (r, by, within = {}) => (['job', 'file', 'branch'].includes(by) && !within.repo ? `${shortRepo(r.repo)} · ${nameOf(by, r[by])}` : nameOf(by, r[by]));

function RowName({ r, by, within }) {
  const repo = !within.repo && shortRepo(r.repo), aside = (...parts) => { const s = parts.filter(Boolean).join(' · '); return s && <span className="text-dim text-[11px] ml-2">{s}</span>; };
  if (by === 'labels') { const l = labelList(r.labels); return l.length ? l.map((x) => <span key={x} className="tag mr-1">{x}</span>) : <span className="text-dim">no labels</span>; }
  if (by === 'job') return <>{r.job}{aside(repo, !within.file && fileName(r.file))}</>;
  if (by === 'file') return <><span className="mono">{fileName(r.file)}</span>{aside(repo, r.workflow !== fileName(r.file) && r.workflow)}</>;
  if (by === 'branch') return <><span className="mono">{r.branch}</span>{aside(repo)}</>;
  return <span className={by === 'repo' ? 'mono' : ''}>{nameOf(by, r[by])}</span>;
}

// The columns of a breakdown; the key is also what the server sorts by.
const COLUMNS = [
  { key: 'runnerSec', label: 'Runner time', title: 'Hours of runner time used by jobs that finished in the window, and the share of the total' },
  { key: 'jobs', label: 'Jobs', title: 'Jobs that finished in the window; skipped jobs are left out' },
  { key: 'runs', label: 'Runs', title: 'Workflow runs those jobs belong to' },
  { key: 'failRate', label: 'Failed', title: 'Jobs that failed or timed out, of those that ended by themselves' },
  { key: 'medianRunSec', label: 'Median run', title: 'Of the jobs that succeeded' },
  { key: 'p90RunSec', label: 'p90 run', title: '90% of the jobs that succeeded took less' },
  { key: 'maxRunSec', label: 'Longest' },
  { key: 'medianWaitSec', label: 'Median wait', title: 'From queued to started' },
  { key: 'p90WaitSec', label: 'p90 wait', title: '90% of jobs waited less' },
  { key: 'lostSec', label: 'Lost', title: 'Runner time of jobs that failed, timed out or were cancelled' },
  { key: 'reruns', label: 'Re-runs', title: 'Jobs that ran as a second or later attempt' },
  { key: 'running', label: 'Now', title: 'Running / waiting for a runner, now' },
];
const SHORT = ['runnerSec', 'jobs', 'failRate', 'p90WaitSec', 'running'];

function Cell({ c, r, brief }) {
  switch (c.key) {
    case 'runnerSec': return (
      <span className="inline-flex items-center gap-2 justify-end">
        {!brief && <span className="inline-block w-14 h-1.5 rounded bg-line overflow-hidden"><span className="block h-full" style={{ width: `${(r.share || 0) * 100}%`, background: SEQ[2] }} /></span>}
        <span className="w-9 text-faint text-right">{share(r.share)}</span><span className="min-w-[52px] text-right">{hours(r.runnerSec)} h</span>
      </span>
    );
    case 'failRate': return <span className={r.failRate > OFTEN && r.jobs >= 5 ? 'lv-warn' : ''} title={`${num(r.failed)} failed, ${num(r.timedOut)} timed out, ${num(r.cancelled)} cancelled`}>{share(r.failRate)}</span>;
    case 'medianWaitSec': case 'p90WaitSec': return <span className={r[c.key] > SLOW_SEC ? 'lv-warn' : ''}>{secs(r[c.key])}</span>;
    case 'lostSec': return <span>{hours(r.lostSec)} h</span>;
    case 'running': return r.running || r.waiting ? <span>{r.running} / <span className={r.waiting ? 'lv-warn' : ''}>{r.waiting}</span></span> : <span className="text-faint">—</span>;
    case 'medianRunSec': case 'p90RunSec': case 'maxRunSec': return secs(r[c.key]);
    default: return r[c.key] ? num(r[c.key]) : <span className="text-faint">0</span>;
  }
}

// One breakdown of the usage report. `brief` shows the few columns that matter, for the overview.
export function Breakdown({ data, params = {}, brief = false, limit = Infinity, sort = 'runnerSec', onSort, maxHeight }) {
  const [find, setFind] = useState('');
  const by = data.by;
  const columns = brief ? COLUMNS.filter((c) => SHORT.includes(c.key)) : COLUMNS;
  const found = find ? data.rows.filter((r) => `${rowTitle(r, by)} ${r.file || ''} ${r.workflow || ''}`.toLowerCase().includes(find.toLowerCase())) : data.rows;
  const rows = found.slice(0, limit);
  return (
    <div className="panel">
      {!brief && (data.rows.length > 12 || find) && (
        <div className="px-2 py-2 border-b border-line flex items-center gap-3 text-[11.5px] text-dim">
          <input className="input w-64 max-w-full" type="search" placeholder={`Find a ${DIMENSION[by].toLowerCase()}`} aria-label={`Find a ${DIMENSION[by].toLowerCase()}`} value={find} onChange={(e) => setFind(e.target.value)} />
          <span>{find ? `${found.length} of ${data.rows.length}` : data.groups > data.rows.length ? `the first ${data.rows.length} of ${num(data.groups)}` : num(data.groups)}</span>
        </div>
      )}
      <div className="overflow-auto" style={{ maxHeight }}>
        <table className="grid w-full text-[12px]">
          <thead><tr><th>{DIMENSION[by]}</th><th>Trend</th>{columns.map((c) => (
            <th key={c.key} className={`text-right ${onSort ? 'cursor-pointer select-none' : ''}`} title={c.title} aria-sort={onSort && sort === c.key ? 'descending' : undefined} onClick={onSort ? () => onSort(c.key) : undefined}>{c.label}{onSort && sort === c.key ? ' ↓' : ''}</th>
          ))}</tr></thead>
          <tbody>
            {rows.map((r) => {
              const to = drill(r, by, params);
              return (
                <tr key={rowKey(r, by)} onClick={openRow(to)}>
                  <td className={`${brief ? 'max-w-[250px]' : 'max-w-[400px]'} truncate`} title={rowTitle(r, by)}><Link to={to}><RowName r={r} by={by} within={params} /></Link></td>
                  <td><Spark values={r.series} color={SEQ[1]} label="Runner time over the window" /></td>
                  {columns.map((c) => <td key={c.key} className="mono text-right"><Cell c={c} r={r} brief={brief} /></td>)}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && <div className="p-4 text-dim text-center">{find ? 'Nothing here has that name.' : 'No job finished in this window.'}</div>}
      </div>
    </div>
  );
}

const RESULT_CLASS = { success: 'lv-ok', failure: 'lv-down', 'timed out': 'lv-down', cancelled: 'text-dim' };
export const Result = ({ value }) => <span className={RESULT_CLASS[value] || 'text-dim'}>{value || '—'}</span>;

export function JobTable({ data, now, showStep = false, empty = 'No job matches.' }) {
  return (
    <div className="panel overflow-auto max-h-[520px]">
      <table className="grid w-full text-[12px]">
        <thead><tr><th>Finished</th><th>Repository</th><th>Workflow file · job</th><th>Result</th>{showStep && <th>Failed at</th>}<th className="text-right">Ran</th><th className="text-right">Waited</th><th>Trigger</th>{!data.public && <><th>Runner</th><th>Branch</th><th>Started by</th></>}</tr></thead>
        <tbody>
          {data.jobs.map((j) => (
            <tr key={j.id} className="!cursor-default">
              <td className="mono text-dim" title={clock(j.endedAt)}>{ago(j.endedAt, now)} ago</td>
              <td className="mono">{shortRepo(j.repo)}</td>
              <td className="max-w-[420px] truncate" title={`${fileName(j.file)} · ${j.job}`}><span className="mono text-dim">{fileName(j.file)}</span> · {j.url ? <a className="link" href={j.url} target="_blank" rel="noreferrer">{j.job}</a> : j.job}{j.attempt > 1 && <span className="tag ml-1.5">attempt {j.attempt}</span>}</td>
              <td><Result value={j.result} /></td>
              {showStep && <td className="max-w-[260px] truncate text-dim" title={j.step || undefined}>{j.step || '—'}</td>}
              <td className="mono text-right">{secs(j.runSec)}</td>
              <td className="mono text-right">{secs(j.waitSec)}</td>
              <td className="mono text-dim">{j.event || '—'}</td>
              {!data.public && <><td className="mono text-dim max-w-[180px] truncate">{j.runner || '—'}</td><td className="mono text-dim max-w-[200px] truncate" title={j.branch || undefined}>{j.branch || '—'}</td><td className="mono text-dim">{j.actor || '—'}</td></>}
            </tr>
          ))}
        </tbody>
      </table>
      {!data.jobs.length && <div className="p-4 text-dim text-center">{empty}</div>}
    </div>
  );
}
