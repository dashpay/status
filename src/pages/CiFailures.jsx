import { ago, clock, num, useNow } from '../lib.js';
import { Link, Section, Stat } from '../ui.jsx';
import { CiHeader, JobTable, Report, WindowPicker } from '../ci-ui.jsx';
import { OFTEN, WINDOW_LABEL, fileName, hours, openRow, share, shortRepo, usageLink, useParams, useReport } from '../ci-names.js';

export default function CiFailures() {
  const { window, set } = useParams();
  const now = useNow(30_000);
  const report = useReport('failures', { window }), latest = useReport('jobs', { window, mode: 'failed' });
  const t = report.data?.totals;
  const age = (ts) => <span title={clock(ts)}>{ago(ts, now)} ago</span>;
  const jobLink = (g) => usageLink({ repo: g.repo, file: g.file, job: g.job, by: 'event', window });
  const fileLink = (g) => usageLink({ repo: g.repo, file: g.file, by: 'job', window });
  return (
    <div>
      <CiHeader title="CI failures" isPublic={report.data?.public}>what is broken now, what fails most, and what only fails sometimes</CiHeader>
      <div className="mt-4 flex justify-end"><WindowPicker value={window} onChange={(w) => set({ window: w })} /></div>
      <div className="mt-2 grid gap-2 grid-cols-2 md:grid-cols-4">
        <Stat label="Failing on default branch" value={t ? t.failingWorkflows : '…'} level={t?.failingWorkflows ? 'down' : undefined} sub="workflows, now" />
        <Stat label="Failed jobs" value={t ? num(t.failed) : '…'} sub={WINDOW_LABEL[window]} />
        <Stat label="Flaky passes" value={t ? num(t.flakes) : '…'} level={t?.flakes ? 'warn' : undefined} sub="failed, then passed on a re-run" />
        <Stat label="Lost to failures" value={t ? `${hours(t.lostSec)} h` : '…'} sub="runner time" />
      </div>

      <Section title="Failing on the default branch now">
        <Report report={report} height={140}>{(d) => (
          <Table head={['Workflow file', 'Since', 'Failed runs in a row', 'Last passed', 'Last run']} rows={d.branches} empty="Every workflow passed its last run on the default branch." render={(b) => [
            <File key="f" g={b} to={fileLink(b)} />, age(b.since), <span key="n" className="mono">{b.failures}{b.branch ? ` on ${b.branch}` : ''}</span>, b.lastSuccessAt ? age(b.lastSuccessAt) : <span className="text-dim">not in 30 days</span>, <Out key="o" url={b.url}>{age(b.lastRunAt)}, {b.event}</Out>]} to={fileLink} />
        )}</Report>
      </Section>

      {report.data?.notStarted.length > 0 && (
        <Section title="Runs GitHub could not start" right={<span className="text-dim text-[11px]">an error in the file, or a reusable workflow it may not use</span>}>
          <Table head={['Workflow file', 'Trigger', 'Runs', 'Last']} rows={report.data.notStarted} render={(b) => [<File key="f" g={b} to={fileLink(b)} />, <span key="e" className="mono">{b.event}</span>, <span key="r" className="mono">{num(b.runs)}</span>, <Out key="o" url={b.url}>{age(b.lastAt)}</Out>]} to={fileLink} />
        </Section>
      )}

      <Section title="Flaky jobs" right={<span className="text-dim text-[11px]">failed, then passed when the same commit was run again</span>}>
        <Report report={report} height={140}>{(d) => (
          <Table head={['Job', 'Flaky passes', 'Failed', 'Usually fails at']} rows={d.flaky} empty="No job failed and then passed on a re-run in this window." render={(g) => [
            <Job key="j" g={g} to={jobLink(g)} />, <span key="n" className="mono">{g.flakes}</span>, <Rate key="r" g={g} />, <Steps key="s" g={g} />]} to={jobLink} />
        )}</Report>
      </Section>

      <Section title="Jobs that fail most">
        <Report report={report} height={300}>{(d) => (
          <Table head={['Job', 'Failed', 'Usually fails at', 'Runner time lost', 'Last failure']} rows={d.failing} empty="No job failed in this window." render={(g) => [
            <Job key="j" g={g} to={jobLink(g)} />, <Rate key="r" g={g} />, <Steps key="s" g={g} />, <span key="l" className="mono">{hours(g.lostSec)} h</span>, <Out key="o" url={g.url}>{age(g.lastAt)}</Out>]} to={jobLink} />
        )}</Report>
      </Section>

      <Section title="Latest failures">
        <Report report={latest} height={300}>{(d) => <JobTable data={d} now={now} showStep empty="No job failed in this window." />}</Report>
      </Section>
    </div>
  );
}

function Table({ head, rows, render, to, empty }) {
  return (
    <div className="panel overflow-auto max-h-[460px]">
      <table className="grid w-full text-[12px]">
        <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={`${r.repo}|${r.file}|${r.job || ''}|${r.event || ''}`} onClick={openRow(to(r))}>{render(r).map((c, i) => <td key={i} className={i ? '' : 'max-w-[460px] truncate'}>{c}</td>)}</tr>)}</tbody>
      </table>
      {!rows.length && <div className="p-4 text-dim text-center">{empty}</div>}
    </div>
  );
}
const File = ({ g, to }) => <Link to={to} title={g.workflow || undefined}><span className="mono text-dim">{shortRepo(g.repo)}</span> · <span className="mono">{fileName(g.file)}</span></Link>;
const Job = ({ g, to }) => <Link to={to} title={`${fileName(g.file)} · ${g.job}`}>{g.job}<span className="text-dim mono text-[11px] ml-2">{shortRepo(g.repo)} · {fileName(g.file)}</span></Link>;
const Rate = ({ g }) => <span className="mono">{num(g.failed + g.timedOut)} of {num(g.jobs)} <span className={g.failRate > OFTEN && g.jobs >= 5 ? 'lv-warn' : 'text-dim'}>({share(g.failRate)})</span></span>;
const Steps = ({ g }) => <span className="block max-w-[380px] truncate text-dim" title={g.steps.map((s) => `${s.step} (${s.count})`).join('\n') || undefined}>{g.steps.length ? g.steps.map((s) => s.step).join(', ') : '—'}</span>;
const Out = ({ url, children }) => (url ? <a className="link" href={url} target="_blank" rel="noreferrer">{children}</a> : children);
