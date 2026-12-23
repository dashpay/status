import { useEffect, useRef, useState } from 'react';
import { ago, bytes, clock, num, secs, useNow } from '../lib.js';
import { Link, Section, Stat } from '../ui.jsx';
import { CiHeader, Coverage, Report, Result, WindowPicker } from '../ci-ui.jsx';
import { OFTEN, fileName, hours, openRow, share, shortRepo, usageLink, useParams, useReport } from '../ci-names.js';

const STATE = { active: null, deleted: 'file removed', disabled_manually: 'switched off', disabled_inactivity: 'off: inactive', disabled_fork: 'off: fork' };
const SHOW = [['all', 'All'], ['used', 'Ran in window'], ['failing', 'Failing on default branch'], ['scheduled', 'Scheduled'], ['off', 'Off or removed'], ['unused', 'Not run']];
const TEST = {
  all: () => true, used: (w) => w.jobs > 0, failing: (w) => w.branch?.failures > 0, scheduled: (w) => !!w.schedule, off: (w) => w.state && w.state !== 'active', unused: (w) => w.state === 'active' && !w.jobs,
};

export default function CiWorkflows() {
  const { all, window, set } = useParams();
  const now = useNow(30_000);
  const [find, setFind] = useState('');
  const report = useReport('workflows', { window }), caches = useReport('caches');
  // The overview links to the caches, which are below a table that has to load first.
  const cachesAt = useRef(null), ready = !!report.data && !!caches.data;
  useEffect(() => { if (ready && location.hash === '#caches') cachesAt.current?.scrollIntoView(); }, [ready]);
  const list = report.data?.workflows || [], show = Object.hasOwn(TEST, all.show) ? all.show : 'all', repo = all.repo || '';
  const repos = [...new Set(list.map((w) => w.repo))].sort();
  const text = find.toLowerCase();
  const rows = list.filter((w) => TEST[show](w) && (!repo || w.repo === repo) && (!text || `${w.repo} ${w.file} ${w.workflow || ''}`.toLowerCase().includes(text)));
  const count = (k) => (report.data ? num(list.filter(TEST[k]).length) : '…');
  return (
    <div>
      <CiHeader title="Workflow files" isPublic={report.data?.public}>every workflow in every repository: whether it is on, how it does and what it costs</CiHeader>
      <div className="mt-3 grid gap-2 grid-cols-2 md:grid-cols-4">
        <Stat label="Workflow files" value={count('all')} sub={report.data ? `in ${repos.length} repositories` : ' '} />
        <Stat label="Ran in window" value={count('used')} sub={`${count('unused')} did not`} />
        <Stat label="Failing on default branch" value={count('failing')} level={list.some(TEST.failing) ? 'down' : undefined} sub="last run failed" />
        <Stat label="Off or removed" value={count('off')} sub="switched off, or the file is gone" />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <input className="input w-64 max-w-full" type="search" placeholder="Find a workflow" aria-label="Find a workflow" value={find} onChange={(e) => setFind(e.target.value)} />
        <select className="input" aria-label="Repository" value={repo} onChange={(e) => set({ repo: e.target.value })}><option value="">all repositories</option>{repos.map((r) => <option key={r} value={r}>{shortRepo(r)}</option>)}</select>
        <select className="input" aria-label="Which workflows" value={show} onChange={(e) => set({ show: e.target.value === 'all' ? undefined : e.target.value })}>{SHOW.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <span className="text-dim text-[12px]">{report.data ? `${rows.length} shown` : ''}</span>
        <div className="sm:ml-auto"><WindowPicker value={window} onChange={(w) => set({ window: w })} /></div>
      </div>
      {report.data && <Coverage data={report.data} />}
      <div className="mt-2">
        <Report report={report} height={520}>{() => (
          <div className="panel overflow-auto max-h-[720px]">
            <table className="grid w-full text-[12px]">
              <thead><tr><th>Repository</th><th>File</th><th>Last run</th><th>Default branch</th><th>Schedule</th><th className="text-right">Runner time</th><th className="text-right">Jobs</th><th className="text-right">Failed</th><th className="text-right">Median job</th><th className="text-right">p90 wait</th></tr></thead>
              <tbody>
                {rows.map((w) => {
                  const to = usageLink({ repo: w.repo, file: w.file, by: 'job', window });
                  return (
                    <tr key={`${w.repo}|${w.file}`} onClick={openRow(to)}>
                      <td className="mono">{shortRepo(w.repo)}</td>
                      <td className="max-w-[380px] truncate" title={w.workflow || undefined}><Link to={to} className="mono">{fileName(w.file)}</Link>{STATE[w.state] && <span className="tag ml-1.5">{STATE[w.state]}</span>}{w.workflow && w.workflow !== fileName(w.file) && <span className="text-dim text-[11px] ml-2">{w.workflow}</span>}</td>
                      <td>{w.latest ? <span title={clock(w.latest.at)}><Result value={w.latest.result || w.latest.status?.replace('_', ' ')} /> <span className="text-dim">{ago(w.latest.at, now)} ago, {w.latest.event}</span></span> : <span className="text-faint">not in 30 days</span>}</td>
                      <td>{!w.branch ? <span className="text-faint">—</span> : w.branch.failures ? <span className="lv-down" title={w.branch.lastSuccessAt ? `last passed ${clock(w.branch.lastSuccessAt)}` : 'has not passed in 30 days'}>failed {w.branch.failures}×{w.branch.name ? ` on ${w.branch.name}` : ''}</span> : <span className="lv-ok">passes</span>}</td>
                      <td className={w.schedule?.late ? 'lv-warn' : 'text-dim'} title={w.schedule ? `last ${clock(w.schedule.lastAt)}` : undefined}>{!w.schedule ? <span className="text-faint">—</span> : w.schedule.late ? `stopped ${ago(w.schedule.lastAt, now)} ago` : w.schedule.everySec ? `about every ${secs(w.schedule.everySec)}` : 'yes'}</td>
                      <td className="mono text-right">{w.runnerSec ? `${hours(w.runnerSec)} h` : <span className="text-faint">—</span>}</td>
                      <td className="mono text-right">{w.jobs ? num(w.jobs) : <span className="text-faint">0</span>}</td>
                      <td className={`mono text-right ${w.failRate > OFTEN ? 'lv-warn' : ''}`}>{share(w.failRate)}</td>
                      <td className="mono text-right">{secs(w.medianRunSec)}</td>
                      <td className="mono text-right">{secs(w.p90WaitSec)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!rows.length && <div className="p-4 text-dim text-center">No workflow matches.</div>}
          </div>
        )}</Report>
      </div>
      <div ref={cachesAt} id="caches" className="scroll-mt-14" />
      <Section title="Actions caches" right={<span className="text-dim text-[11px]">10 GB included per repository</span>}>
        <Report report={caches} height={160}>{(d) => (
          <div className="panel overflow-auto max-h-[420px]">
            <table className="grid w-full text-[12px]">
              <thead><tr><th>Repository</th><th className="text-right">Size</th><th className="text-right">Of the included size</th><th className="text-right">Entries</th></tr></thead>
              <tbody>{d.repos.map((c) => <tr key={c.repo} className="!cursor-default"><td className="mono">{shortRepo(c.repo)}</td><td className="mono text-right">{bytes(c.bytes)}</td><td className={`mono text-right ${c.bytes >= 0.95 * d.limit ? 'lv-warn' : ''}`}>{share(c.bytes / d.limit)}</td><td className="mono text-right">{num(c.count)}</td></tr>)}</tbody>
            </table>
            {!d.repos.length && <div className="p-4 text-dim text-center">No cache sizes read from GitHub yet.</div>}
          </div>
        )}</Report>
      </Section>
    </div>
  );
}
