import { num, secs } from '../lib.js';
import { Dot, Link, Section, Stat } from '../ui.jsx';
import { TipLayer } from '../charts.jsx';
import { useTip } from '../viz.js';
import { Breakdown, Change, CiHeader, Coverage, Report, UsageChart, WindowPicker } from '../ci-ui.jsx';
import { OFTEN, SLOW_SEC, WINDOW_LABEL, hours, share, usageLink, useParams, useReport } from '../ci-names.js';

export default function CiOverview() {
  const { window, set } = useParams();
  const [bind, tip] = useTip();
  const attention = useReport('attention');
  const repos = useReport('usage', { window, by: 'repo' }), files = useReport('usage', { window, by: 'file' });
  const labels = useReport('usage', { window, by: 'labels' }), events = useReport('usage', { window, by: 'event' });
  const t = repos.data?.totals, bad = t && t.failed + t.timedOut;
  const more = (by) => <Link className="link text-[12px]" to={usageLink({ by, window })}>Show all</Link>;
  return (
    <div>
      <TipLayer tip={tip} />
      <CiHeader title="CI overview" isPublic={repos.data?.public}>every GitHub Actions job in the dashpay organisation, whichever runner it uses</CiHeader>
      <Attention report={attention} />
      <div className="mt-5 flex items-center justify-between gap-3">
        <h2 className="label !text-[12px] !text-fg">Last {WINDOW_LABEL[window]}</h2>
        <WindowPicker value={window} onChange={(w) => set({ window: w })} />
      </div>
      {repos.data && <Coverage data={repos.data} />}
      <div className="mt-2 grid gap-2 grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Now" value={t ? `${t.running} running` : '…'} sub={t ? `${t.waiting} waiting for a runner` : ' '} title="Jobs running and waiting for a runner now" />
        <Stat label="Runner time" value={t ? `${hours(t.runnerSec)} h` : '…'} sub={t?.prev ? <Change now={t.runnerSec} before={t.prev.runnerSec} window={window} /> : t ? `${num(Math.round(t.runnerSec / Math.max(1, t.jobs)))} s per job` : ' '} title="Runner time of all jobs that finished in the window" />
        <Stat label="Jobs" value={t ? num(t.jobs) : '…'} sub={t ? `${num(t.runs)} runs` : ' '} title="Jobs that finished in the window; skipped jobs are left out" />
        <Stat label="Failed" value={t ? share(t.failRate) : '…'} level={t?.failRate > OFTEN ? 'warn' : undefined} sub={t ? `${num(bad)} failed · ${num(t.cancelled)} cancelled` : ' '} title="Of the jobs that ended by themselves" />
        <Stat label="Wait for a runner" value={t ? secs(t.p90WaitSec) : '…'} level={t?.p90WaitSec > SLOW_SEC ? 'warn' : undefined} sub={t ? `p90 · median ${secs(t.medianWaitSec)}` : ' '} title="90% of jobs waited less, from queued to started" />
        <Stat label="Lost runner time" value={t ? `${hours(t.lostSec)} h` : '…'} sub={t ? `${share(t.runnerSec ? t.lostSec / t.runnerSec : 0)} of all · ${num(t.reruns)} re-runs` : ' '} title="Runner time of jobs that failed, timed out or were cancelled" />
      </div>
      <div className="grid grid-cols-1 gap-x-4 xl:grid-cols-2">
        <Section title="Runner time by repository"><Report report={repos} height={250}>{(d) => <div className="panel p-3"><UsageChart data={d} metric="time" bind={bind} /></div>}</Report></Section>
        <Section title="Jobs running and waiting"><Report report={repos} height={250}>{(d) => <div className="panel p-3"><UsageChart data={d} metric="load" bind={bind} /></div>}</Report></Section>
        <Section title="Repositories" right={more('repo')}><Report report={repos} height={320}>{(d) => <Breakdown data={d} params={{ window }} brief limit={10} />}</Report></Section>
        <Section title="Workflow files" right={more('file')}><Report report={files} height={320}>{(d) => <Breakdown data={d} params={{ window }} brief limit={10} />}</Report></Section>
        <Section title="Runner labels" right={more('labels')}><Report report={labels} height={320}>{(d) => <Breakdown data={d} params={{ window }} brief limit={10} />}</Report></Section>
        <Section title="Triggers" right={more('event')}><Report report={events} height={320}>{(d) => <Breakdown data={d} params={{ window }} brief limit={10} />}</Report></Section>
      </div>
    </div>
  );
}

function Attention({ report }) {
  return (
    <Section title="Needs a look">
      <Report report={report} height={160}>{(d) => (d.items.length ? (
        <div className="gap-2 columns-1 lg:columns-2 2xl:columns-3 -mb-2">
          {d.items.map((i) => (
            <article key={i.id} data-attention={i.id} className="panel px-3 py-2 mb-2 break-inside-avoid text-[12px]">
              <div className="flex items-start gap-2"><Dot level={i.level} title={{ down: 'problem', warn: 'warning', info: 'note' }[i.level]} className="mt-1" /><Link to={i.to} className="font-semibold hover:underline">{i.title}</Link></div>
              {i.detail && <p className="mt-1 text-dim">{i.detail}</p>}
              {i.lines.length > 0 && (
                <ul className="mt-1.5 space-y-0.5">
                  {i.lines.map((l, n) => (
                    <li key={n} className="flex gap-2 min-w-0">
                      <span className="truncate" title={l.text}>{l.to ? <Link className="link" to={l.to}>{l.text}</Link> : l.text}</span>
                      <span className="ml-auto text-dim shrink-0">{l.url ? <a className="hover:underline" href={l.url} target="_blank" rel="noreferrer">{l.note} ↗</a> : l.note}</span>
                    </li>
                  ))}
                  {i.more > 0 && <li><Link className="text-dim hover:text-fg" to={i.to}>and {i.more} more</Link></li>}
                </ul>
              )}
            </article>
          ))}
        </div>
      ) : <div className="panel px-3 py-2 text-[12px] flex items-center gap-2"><Dot level="ok" />Nothing stands out: no long waits, no known failures on default branches, every runner host reports.</div>)}</Report>
    </Section>
  );
}
