import { useState } from 'react';
import { num, secs, useNow } from '../lib.js';
import { Section, Stat } from '../ui.jsx';
import { TipLayer } from '../charts.jsx';
import { useTip } from '../viz.js';
import { Breakdown, Change, Choice, CiHeader, Coverage, JobTable, Report, UsageChart, WindowPicker } from '../ci-ui.jsx';
import { DIMENSION, OFTEN, SLOW_SEC, hours, nameOf, share, useParams, useReport } from '../ci-names.js';

const METRICS = [['time', 'Runner time'], ['jobs', 'Results'], ['load', 'Running and waiting'], ['wait', 'Wait']];
const MODES = [['recent', 'Latest'], ['failed', 'Failed'], ['longest', 'Longest'], ['waited', 'Longest wait']];

export default function CiUsage() {
  const { all, filters, window, set } = useParams();
  const now = useNow(30_000);
  const [bind, tip] = useTip();
  const [mode, setMode] = useState('recent');
  const by = Object.hasOwn(DIMENSION, all.by) ? all.by : 'repo', metric = METRICS.some(([m]) => m === all.chart) ? all.chart : 'time', sort = all.sort || 'runnerSec';
  const usage = useReport('usage', { ...filters, window, by, sort });
  const jobs = useReport('jobs', { ...filters, window, mode });
  const d = usage.data, t = d?.totals;
  const dims = Object.keys(DIMENSION).filter((k) => !d || d.dimensions.includes(k));
  // Taking away a repository takes away the file and the job in it.
  const without = (k) => set({ [k]: undefined, ...(k === 'repo' ? { file: undefined, job: undefined, branch: undefined } : k === 'file' ? { job: undefined } : {}) });
  const chips = Object.entries(filters);
  return (
    <div>
      <TipLayer tip={tip} />
      <CiHeader title="CI usage" isPublic={d?.public}>where runner time goes; select a row to look inside it</CiHeader>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Choice label="Group by" value={d?.by || by} options={dims.map((k) => [k, DIMENSION[k]])} onChange={(v) => set({ by: v, sort: undefined })} />
        <div className="lg:ml-auto"><WindowPicker value={window} onChange={(w) => set({ window: w })} /></div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 min-h-[26px] text-[12px]">
        {chips.length ? chips.map(([k, v]) => <button key={k} type="button" className="chip on max-w-full" onClick={() => without(k)} aria-label={`Remove the filter ${DIMENSION[k]} ${nameOf(k, v)}`}><span className="text-dim">{DIMENSION[k]}</span><span className="truncate">{nameOf(k, v)}</span><span aria-hidden="true">×</span></button>) : <span className="text-dim">All repositories and runners</span>}
        {chips.length > 1 && <button type="button" className="text-dim hover:text-fg text-[11.5px]" onClick={() => set(Object.fromEntries(chips.map(([k]) => [k, undefined])))}>Clear all</button>}
      </div>
      {d && <Coverage data={d} />}
      <div className="mt-2 grid gap-2 grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Runner time" value={t ? `${hours(t.runnerSec)} h` : '…'} sub={t?.prev ? <Change now={t.runnerSec} before={t.prev.runnerSec} window={window} /> : ' '} />
        <Stat label="Jobs" value={t ? num(t.jobs) : '…'} sub={t ? `${num(t.runs)} runs · ${num(t.reruns)} re-runs` : ' '} />
        <Stat label="Failed" value={t ? share(t.failRate) : '…'} level={t?.failRate > OFTEN ? 'warn' : undefined} sub={t ? `${num(t.failed)} failed · ${num(t.timedOut)} timed out` : ' '} />
        <Stat label="Median run" value={t ? secs(t.medianRunSec) : '…'} sub={t ? `p90 ${secs(t.p90RunSec)} · longest ${secs(t.maxRunSec)}` : ' '} title="Of the jobs that succeeded" />
        <Stat label="Wait for a runner" value={t ? secs(t.p90WaitSec) : '…'} level={t?.p90WaitSec > SLOW_SEC ? 'warn' : undefined} sub={t ? `p90 · median ${secs(t.medianWaitSec)}` : ' '} title="90% of jobs waited less, from queued to started" />
        <Stat label="Lost runner time" value={t ? `${hours(t.lostSec)} h` : '…'} sub={t ? `${share(t.runnerSec ? t.lostSec / t.runnerSec : 0)} · ${num(t.cancelled)} jobs cancelled` : ' '} title="Runner time of jobs that failed, timed out or were cancelled" />
      </div>
      <Section title="Over time" right={<Choice label="Chart" value={metric} options={METRICS} onChange={(m) => set({ chart: m === 'time' ? undefined : m })} />}>
        <Report report={usage} height={250}>{(data) => <div className="panel p-3"><UsageChart data={data} metric={metric} bind={bind} within={filters} /></div>}</Report>
      </Section>
      <Section title={`By ${DIMENSION[d?.by || by].toLowerCase()}`}>
        <Report report={usage} height={360}>{(data) => <Breakdown key={data.by} data={data} params={{ ...filters, window }} sort={sort} onSort={(k) => set({ sort: k === 'runnerSec' ? undefined : k })} maxHeight={620} />}</Report>
      </Section>
      {filters.file && filters.repo && <Steps filters={filters} window={window} />}
      <Section title="Jobs" right={<Choice label="Which jobs" value={mode} options={MODES} onChange={setMode} />}>
        <Report report={jobs} height={360}>{(data) => <JobTable data={data} now={now} showStep={mode === 'failed'} />}</Report>
      </Section>
    </div>
  );
}

function Steps({ filters, window }) {
  const report = useReport('steps', { repo: filters.repo, file: filters.file, job: filters.job, window });
  return (
    <Section title={filters.job ? 'Steps of this job' : 'Steps of this workflow'} right={<span className="text-dim text-[11px]">whole days{window === '90d' ? `, the last ${report.data?.days || 35} days` : ''}</span>}>
      <Report report={report} height={200}>{(d) => (
        <div className="panel overflow-auto max-h-[420px]">
          <table className="grid w-full text-[12px]">
            <thead><tr><th>Step</th><th className="text-right">Time</th><th className="text-right">Share</th><th className="text-right">Average</th><th className="text-right">Longest</th><th className="text-right">Runs</th><th className="text-right">Failed</th></tr></thead>
            <tbody>
              {d.steps.map((s) => (
                <tr key={s.step} className="!cursor-default">
                  <td className="max-w-[520px] truncate" title={s.step}>{s.step}</td><td className="mono text-right">{hours(s.sec)} h</td><td className="mono text-right text-dim">{share(s.share)}</td>
                  <td className="mono text-right">{secs(s.meanSec)}</td><td className="mono text-right">{secs(s.maxSec)}</td><td className="mono text-right">{num(s.runs)}</td><td className={`mono text-right ${s.failed ? 'lv-warn' : 'text-faint'}`}>{num(s.failed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!d.steps.length && <div className="p-4 text-dim text-center">No step times recorded for it in this window yet.</div>}
        </div>
      )}</Report>
    </Section>
  );
}
