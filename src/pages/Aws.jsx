import { Fragment, useMemo, useState } from 'react';
import { ago, api, bytes, clock, useNow, useResource, useSession } from '../lib.js';
import { Empty, Err, Section, Stat } from '../ui.jsx';
import { Columns, HBars, MiniColumns, TipLayer, TipRow } from '../charts.jsx';
import { SERIES, useTip } from '../viz.js';

const usd = (v, digits = 0) => (v == null ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`);
const STATE = { running: 'lv-ok', stopped: 'text-dim', stopping: 'lv-warn', pending: 'lv-info', 'shutting-down': 'lv-warn', terminated: 'text-faint' };
// Rough monthly list prices (us-east-1) for things that cost money while idle.
const EIP_MONTH = 3.65, GP_GIB_MONTH = 0.08, SNAP_GIB_MONTH = 0.05, ECR_GB_MONTH = 0.10;

export default function Aws() {
  const session = useSession();
  const now = useNow(5000);
  // Signed out: resource aggregates only. Costs require a server-verified session.
  const { data, error } = useResource(session.loaded ? `/api/aws?as=${session.user?.id || 'public'}` : null, (t) => t === 'aws');
  const [bind, tip] = useTip();
  if (!session.loaded) return <div className="mt-6 text-dim">Loading…</div>;
  if (error) return <div className="mt-6">{error.status === 404 ? <Empty>{error.message}</Empty> : <Err error={error} />}</div>;
  if (!data) return <div className="mt-6 text-dim">Loading…</div>;
  const viewer = session.user?.id || 'public';
  if (data.public) return <PublicInventory inv={data} now={now} bind={bind} tip={tip} signedIn={!!session.user} viewer={viewer} />;
  return <Inventory inv={data} now={now} bind={bind} tip={tip} viewer={viewer} />;
}

function Inventory({ inv, now, bind, tip, viewer }) {
  const running = inv.instances.filter((i) => i.state === 'running');
  const vcpus = running.reduce((a, i) => a + (i.vcpus || 0), 0);
  const ebsGiB = inv.volumes.reduce((a, v) => a + (v.sizeGiB || 0), 0);
  const unattached = inv.volumes.filter((v) => !v.attachedTo && v.state === 'available');
  const idleIps = inv.addresses.filter((a) => !a.associated);
  const stopped = inv.instances.filter((i) => i.state === 'stopped');
  const volById = Object.fromEntries(inv.volumes.map((v) => [v.id, v]));
  const snapGiB = inv.snapshots.reduce((a, s) => a + s.sizeGiB, 0);
  const ecrBytes = inv.ecr.reduce((a, r) => a + r.bytes, 0);
  const c = inv.costs;
  const regionsInUse = [...new Set([...inv.instances, ...inv.volumes, ...inv.addresses, ...inv.loadBalancers, ...inv.natGateways].map((x) => x.region))].sort();
  const waste = [
    ...unattached.map((v) => ({ kind: 'Unattached volume', what: `${v.id}${v.name ? ` (${v.name})` : ''}`, region: v.region, detail: `${v.sizeGiB} GiB ${v.type}, since ${v.createTime?.slice(0, 10)}`, month: v.sizeGiB * GP_GIB_MONTH })),
    ...idleIps.map((a) => ({ kind: 'Unassociated Elastic IP', what: `${a.publicIp}${a.name ? ` (${a.name})` : ''}`, region: a.region, detail: a.allocationId, month: EIP_MONTH })),
    ...stopped.map((i) => { const gib = i.volumes.reduce((s, v) => s + (volById[v]?.sizeGiB || 0), 0); return { kind: 'Stopped instance', what: `${i.tags.Name || i.id}`, region: i.region, detail: `${i.type}, ${gib} GiB EBS still billed, launched ${i.launchTime?.slice(0, 10)}`, month: gib * GP_GIB_MONTH }; }),
    ...inv.ecr.filter((r) => r.untagged > 50 || r.bytes > 50e9).map((r) => ({ kind: 'Container images', what: r.name, region: r.region, detail: `${r.images.toLocaleString('en-US')} images, ${r.untagged.toLocaleString('en-US')} untagged, ${bytes(r.bytes)}: no lifecycle policy trimming it?`, month: (r.bytes / 1e9) * ECR_GB_MONTH })),
    ...inv.snapshots.filter((s) => s.sizeGiB > 500).map((s) => ({ kind: 'EBS snapshots', what: `${s.count} snapshots`, region: s.region, detail: `${s.sizeGiB.toLocaleString('en-US')} GiB provisioned, oldest ${s.oldest?.slice(0, 10)} (billed on changed blocks)`, month: null })),
    ...inv.loadBalancers.filter((l) => l.type === 'classic' && l.instances === 0).map((l) => ({ kind: 'Classic load balancer without instances', what: l.name, region: l.region, detail: l.dns, month: 18 })),
  ].sort((a, b) => (b.month || 0) - (a.month || 0));
  return (
    <div>
      <TipLayer tip={tip} />
      <div className="mt-5 flex flex-wrap items-baseline gap-x-3">
        <h1 className="text-[16px] font-semibold">AWS</h1>
        <span className="text-dim text-[12px]">account inventory across {inv.regions.length} enabled regions ({regionsInUse.length} in use) · collected <span title={clock(inv.at)}>{ago(inv.at, now)} ago</span> in {Math.round(inv.tookMs / 1000)}s</span>
      </div>
      <div className="mt-3 grid gap-2 grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Instances running" value={running.length} sub={`${vcpus.toLocaleString('en-US')} vCPU · ${stopped.length} stopped`} />
        <Stat label="Cost · month to date" value={usd(c?.monthToDate)} sub={c ? `last month ${usd(c.lastMonth)}` : 'Cost Explorer not read yet'} />
        <Stat label="Month-end estimate" value={usd(c?.monthEndEstimate)} sub={c ? `Cost Explorer forecast · ${ago(c.at, now)} ago` : ''} level={c?.monthEndEstimate && c.lastMonth && c.monthEndEstimate > c.lastMonth * 1.15 ? 'warn' : undefined} />
        <Stat label="EBS volumes" value={`${(ebsGiB / 1024).toFixed(1)} TiB`} sub={`${inv.volumes.length} volumes · ${unattached.length} unattached`} level={unattached.length ? 'warn' : undefined} />
        <Stat label="Elastic IPs" value={inv.addresses.length} sub={`${idleIps.length} not associated`} level={idleIps.length ? 'warn' : undefined} />
        <Stat label="Load balancers · NAT" value={`${inv.loadBalancers.length} · ${inv.natGateways.length}`} sub={`${inv.cloudfront.length} CloudFront · ${inv.lambda.length} Lambda`} />
      </div>
      {inv.errors.length > 0 && (
        <div className="mt-3 panel px-3 py-2 text-[12px]">
          <div className="lv-warn mb-1">{inv.errors.length} part(s) of the inventory could not be read</div>
          {inv.errors.slice(0, 8).map((e, i) => <div key={i} className="mono text-dim truncate">{e.region} · {e.scope}: {e.error}</div>)}
        </div>
      )}

      {c && (
        <div className="grid grid-cols-1 gap-x-4 xl:grid-cols-2">
          <CostByService c={c} bind={bind} />
          <DailyCost c={c} bind={bind} />
        </div>
      )}

      <Egress viewer={viewer} now={now} bind={bind} />

      {waste.length > 0 && (
        <Section title={`Worth a look (${waste.length})`} right={<span className="text-dim text-[11px]">idle resources that still bill; monthly figures are list-price estimates</span>}>
          <div className="panel overflow-x-auto max-h-[360px]">
            <table className="grid w-full text-[12px]">
              <thead><tr><th>What</th><th>Resource</th><th>Region</th><th>Detail</th><th className="text-right">≈ per month</th></tr></thead>
              <tbody>{waste.map((w, i) => <tr key={i}><td>{w.kind}</td><td className="mono">{w.what}</td><td className="mono text-dim">{w.region}</td><td className="text-dim max-w-[520px] truncate" title={w.detail}>{w.detail}</td><td className="mono text-right">{w.month != null ? usd(w.month) : '—'}</td></tr>)}</tbody>
            </table>
          </div>
        </Section>
      )}

      <Instances inv={inv} now={now} />

      <div className="grid grid-cols-1 gap-x-4 xl:grid-cols-2">
        <Section title={`Load balancers (${inv.loadBalancers.length})`}>
          <Table rows={inv.loadBalancers} empty="No load balancers." cols={[['Name', (l) => <span className="mono">{l.name}</span>], ['Type', (l) => l.type], ['Region', (l) => <span className="mono text-dim">{l.region}</span>], ['DNS', (l) => <span className="mono text-dim truncate block max-w-[300px]" title={l.dns}>{l.dns}</span>], ['State', (l) => l.state || (l.instances != null ? `${l.instances} instances` : '—')]]} />
        </Section>
        <Section title={`CloudFront (${inv.cloudfront.length}) · NAT gateways (${inv.natGateways.length})`}>
          <Table rows={inv.cloudfront} empty="No distributions." cols={[['Distribution', (d) => <span className="mono">{d.id}</span>], ['Aliases', (d) => <span className="mono">{d.aliases.join(', ') || d.domain}</span>], ['Status', (d) => (d.enabled ? d.status : 'disabled')]]} />
          <div className="mt-2"><Table rows={inv.natGateways} empty="No NAT gateways." cols={[['NAT gateway', (n) => <span className="mono">{n.name || n.id}</span>], ['Region', (n) => <span className="mono text-dim">{n.region}</span>], ['Public IP', (n) => <span className="mono">{n.publicIp || '—'}</span>], ['State', (n) => n.state]]} /></div>
        </Section>
        <Section title={`Container registries (${inv.ecr.length})`} right={<span className="text-dim text-[11px]">{bytes(ecrBytes)} stored</span>}>
          <Table rows={[...inv.ecr].sort((a, b) => b.bytes - a.bytes)} empty="No ECR repositories." cols={[['Repository', (r) => <span className="mono">{r.name}</span>], ['Region', (r) => <span className="mono text-dim">{r.region}</span>], ['Images', (r) => <span className="mono">{r.images.toLocaleString('en-US')}</span>, 'right'], ['Untagged', (r) => <span className="mono">{r.untagged.toLocaleString('en-US')}</span>, 'right'], ['Size', (r) => <span className="mono">{bytes(r.bytes)}</span>, 'right'], ['Last push', (r) => <span className="mono text-dim">{r.lastPush ? `${ago(r.lastPush, now)} ago` : '—'}</span>]]} />
        </Section>
        <Section title={`Snapshots · Lambda · DynamoDB · S3`}>
          <div className="panel p-3 text-[12px] space-y-2">
            <div><span className="text-dim">EBS snapshots:</span> {inv.snapshots.length ? inv.snapshots.map((s) => <span key={s.region} className="mono mr-3">{s.region} {s.count} ({s.sizeGiB.toLocaleString('en-US')} GiB)</span>) : '—'}<span className="text-faint"> · {snapGiB.toLocaleString('en-US')} GiB provisioned in all</span></div>
            <div><span className="text-dim">Lambda ({inv.lambda.length}):</span> <span className="mono">{inv.lambda.map((f) => `${f.name} (${f.region})`).join(', ') || '—'}</span></div>
            <div><span className="text-dim">DynamoDB ({inv.dynamodb.length}):</span> <span className="mono">{inv.dynamodb.map((t) => `${t.name} (${t.region})`).join(', ') || '—'}</span></div>
            <div><span className="text-dim">S3 buckets ({inv.s3.length}):</span> <span className="mono">{inv.s3.map((b) => b.name).join(', ') || '—'}</span></div>
          </div>
        </Section>
      </div>
    </div>
  );
}

// Resource aggregates remain public; dollar amounts are only shown after sign-in.
function PublicInventory({ inv, now, bind, tip, signedIn, viewer }) {
  const c = signedIn ? inv.costs : null;
  const s = inv.storage;
  const breakdown = (title, rows) => (
    <Section title={title}>
      <div className="panel p-3">
        <HBars rows={rows.slice(0, 10).map((r) => ({ label: r.label, value: r.count, vcpus: r.vcpus, memoryGiB: r.memoryGiB }))} bind={bind} format={(v) => v.toLocaleString('en-US')} color={SERIES[0]}
          tip={(r) => (<><div className="text-dim mb-0.5">{r.label}</div><TipRow value={r.value} label="running instances" /><TipRow value={r.vcpus} label="vCPU" /><TipRow value={`${r.memoryGiB} GiB`} label="memory" /></>)} />
      </div>
    </Section>
  );
  return (
    <div>
      <TipLayer tip={tip} />
      <div className="mt-5 flex flex-wrap items-baseline gap-x-3">
        <h1 className="text-[16px] font-semibold">AWS</h1>
        <span className="text-dim text-[12px]">what DCG runs for Dash networks, across {inv.regionsInUse} regions · updated <span title={clock(inv.at)}>{ago(inv.at, now)} ago</span></span>
      </div>
      <div className="mt-2 text-[12px] text-dim">{signedIn ? 'Summary view: resource totals and costs. Detailed inventory requires additional access.' : 'Public view: resource totals and breakdowns. Sign in to view costs.'}</div>
      <div className={`mt-3 grid gap-2 grid-cols-2 ${signedIn ? 'md:grid-cols-3 xl:grid-cols-6' : 'xl:grid-cols-4'}`}>
        <Stat label="Instances running" value={inv.instances.running} sub={`${inv.instances.vcpus.toLocaleString('en-US')} vCPU · ${inv.instances.memoryGiB.toLocaleString('en-US')} GiB`} />
        {signedIn && <Stat label="Cost · month to date" value={usd(c?.monthToDate)} sub={c ? `last month ${usd(c.lastMonth)}` : '—'} />}
        {signedIn && <Stat label="Month-end estimate" value={usd(c?.monthEndEstimate)} sub={c ? 'Cost Explorer forecast' : ''} />}
        <Stat label="Block storage" value={`${(s.ebsGiB / 1024).toFixed(1)} TiB`} sub={`${s.volumes} EBS volumes`} />
        <Stat label="Container images" value={bytes(s.ecrBytes)} sub={`${s.ecrImages.toLocaleString('en-US')} images`} />
        <Stat label="Edge and network" value={`${inv.network.loadBalancers} LB · ${inv.network.cloudfront} CDN`} sub={`${inv.network.elasticIps} Elastic IPs · ${inv.network.natGateways} NAT`} />
      </div>
      {c && (
        <div className="grid grid-cols-1 gap-x-4 xl:grid-cols-2">
          <CostByService c={c} bind={bind} />
          <DailyCost c={c} bind={bind} />
        </div>
      )}
      <Egress viewer={viewer} now={now} bind={bind} />
      <div className="grid grid-cols-1 gap-x-4 lg:grid-cols-2">
        {breakdown('Running instances by network', inv.byNetwork)}
        {breakdown('Running instances by region', inv.byRegion)}
        {breakdown('Running instances by family', inv.byFamily)}
        {breakdown('Running instances by architecture', inv.byArch)}
      </div>
      <div className="grid grid-cols-1 gap-x-4 lg:grid-cols-2">
        <Section title="Block storage by volume type">
          <div className="panel p-3">
            <HBars rows={s.ebsByType.map((r) => ({ label: r.label, value: r.gib }))} bind={bind} format={(v) => `${v.toLocaleString('en-US')} GiB`} color={SERIES[0]}
              tip={(r) => (<><div className="text-dim mb-0.5">{r.label}</div><TipRow value={`${r.value.toLocaleString('en-US')} GiB`} label="provisioned" /></>)} />
          </div>
        </Section>
        <Section title="Everything else">
          <div className="panel p-3 grid grid-cols-2 sm:grid-cols-3 gap-3 text-[12px]">
            {[['EBS snapshots', `${s.snapshotsGiB.toLocaleString('en-US')} GiB`], ['S3 buckets', s.s3Buckets], ['Lambda functions', inv.serverless.lambda], ['DynamoDB tables', inv.serverless.dynamodb],
              ['Stopped instances', inv.instances.stopped], ['Regions enabled', inv.regions]].map(([k, v]) => (
              <div key={k}><div className="text-dim text-[11px]">{k}</div><div className="mono text-[15px]">{v}</div></div>
            ))}
          </div>
        </Section>
      </div>
    </div>
  );
}

// Data transfer out per network and region against its own baseline
// (agent/aws-egress.js). Everybody sees the figures; an administrator also the
// instances that send the most and the outside addresses taking it.
const EGRESS_STATE = { normal: ['ok', 'normal'], above: ['warn', 'above baseline'], high: ['down', 'far above baseline'], learning: ['stopped', 'no baseline yet'] };
const raised = (g) => g.state === 'above' || g.state === 'high';
function Egress({ viewer, now, bind }) {
  const session = useSession();
  const { data: report } = useResource(`/api/aws/egress?as=${viewer}`, (t) => t === 'aws');
  // The block list: a count for everybody; for an administrator the addresses, and where the agent has them in place.
  const { data: blocks, reload } = useResource(`/api/aws/blocks?as=${viewer}`, (t) => t === 'aws');
  const data = report?.groups ? report : null;
  // No report yet (the agent makes the first one within minutes) and nothing blocked: no section.
  if (!data && !blocks?.count) return null;
  const groups = [...(data?.groups || [])].sort((a, b) => Number(raised(b)) - Number(raised(a)) || b.last24hBytes - a.last24hBytes);
  const candidates = (data?.peers || []).filter((p) => p.candidate);
  const end = Date.parse(data?.windowEndsAt);
  const dayEnds = (g, i) => (Number.isFinite(end) ? clock(end - (g.daily.length - 1 - i) * 86400_000).slice(5, 16) + 'Z' : '—');
  return (
    <Section title="Data transfer out" right={data && <span className="text-dim text-[11px]">
      NetworkOut · 6 h against the 14-day median · <span className={data.stale ? 'lv-warn' : ''} title={clock(data.at)}>collected {ago(data.at, now)} ago</span>
      {data.incomplete > 0 && <span className="lv-warn"> · {data.incomplete} region(s) not read</span>}</span>}>
      {data && <div className="panel overflow-x-auto max-h-[420px]">
        <table className="grid w-full text-[12px]">
          <thead><tr><th>Network</th><th>Region</th><th className="num">Instances</th><th className="num">Baseline / day</th><th className="num">Last 24 h</th><th className="num">Last 6 h</th><th className="num">Expected</th><th className="num">Ratio</th><th>15 days</th><th>State</th></tr></thead>
          <tbody>
            {groups.map((g) => {
              const [level, label] = EGRESS_STATE[g.state] || EGRESS_STATE.learning;
              return (
                <Fragment key={`${g.region}/${g.group}`}>
                  <tr>
                    <td className="mono">{g.group}</td>
                    <td className="mono text-dim">{g.region}</td>
                    <td className="num">{g.instances}</td>
                    <td className="num">{bytes(g.baselinePerDayBytes)}</td>
                    <td className="num">{bytes(g.last24hBytes)}</td>
                    <td className={`num ${raised(g) ? `lv-${level}` : ''}`}>{bytes(g.recent6hBytes)}</td>
                    <td className="num text-dim">{bytes(g.expected6hBytes)}</td>
                    <td className={`num ${raised(g) ? `lv-${level}` : ''}`}>{g.ratio != null ? g.ratio.toFixed(1) : '—'}</td>
                    <td><MiniColumns values={g.daily} reference={g.baselinePerDayBytes} bind={bind} color={SERIES[0]} label={`${g.group} ${g.region}: bytes sent per day, 15 days`}
                      tip={(v, i) => (<><div className="text-dim mb-0.5">24 h to {dayEnds(g, i)}</div><TipRow value={bytes(v)} label="sent" />{g.baselinePerDayBytes != null && <TipRow value={bytes(g.baselinePerDayBytes)} label="baseline (dashed)" />}</>)} /></td>
                    <td><span className={`inline-flex items-center gap-1.5 lv-${level}`}><span className={`dot bg-lv-${level}`} />{label}</span>{g.since && <span className="text-dim ml-2" title={clock(g.since)}>for {ago(g.since, now)}</span>}</td>
                  </tr>
                  {raised(g) && g.top?.length > 0 && (
                    <tr className="detail"><td colSpan={10}>
                      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11.5px]">
                        <span className="text-dim">Above their own median, last 6 h:</span>
                        {g.top.map((i) => <span key={i.id} className="mono" title={i.id}>{i.name || i.id} <span className="text-fg">{bytes(i.recent6hBytes)}</span> <span className="text-faint">/ {bytes(i.expected6hBytes)}</span></span>)}
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {!groups.length && <div className="p-4 text-dim text-center">No group was read.</div>}
      </div>}
      {candidates.length > 0 && (
        <div className="panel overflow-x-auto max-h-[300px] mt-2">
          <table className="grid w-full text-[12px]">
            <thead><tr><th>Outside address on several nodes at once</th><th>Network</th><th>Client</th><th className="num">Nodes</th><th className="num">Sent on open connections</th><th className="num">As blocks</th><th className="num">Rate</th><th>Seen</th>{session.admin && <th>Network ACLs</th>}</tr></thead>
            <tbody>{candidates.map((p) => (
              <tr key={`${p.network}/${p.address}`} data-peer={p.address}>
                <td className="mono">{p.address}{p.inbound ? <span className="tag ml-1">inbound</span> : null}</td>
                <td className="mono text-dim">{p.network}</td>
                <td className="mono">{p.client}</td>
                <td className="num" title={`${p.countingHosts} of the ${p.hosts} nodes it is on each measured it for themselves`}>{p.countingHosts}<span className="text-faint"> / {p.hosts}</span></td>
                <td className="num">{bytes(p.sentBytes)}</td>
                <td className="num text-dim">{bytes(p.blockBytes)}</td>
                <td className="num">{bytes(p.bytesPerSecond)}/s</td>
                <td className="mono text-dim" title={clock(p.at)}>{ago(p.at, now)} ago</td>
                {session.admin && <td className="!whitespace-normal">{p.blocked ? <span className="tag">blocked</span> : <BlockAddress address={p.address} reload={reload} />}</td>}
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Blocked blocks={blocks} now={now} admin={session.admin} reload={reload} />
    </Section>
  );
}

// Block an address at the network ACLs (administrators). It asks why, and for how long.
const BLOCK_DAYS = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, 'a year'], [null, 'until removed']];
function BlockAddress({ address, reload }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  if (!open) return <button className="btn !py-0.5 !px-2 !text-[11.5px]" onClick={() => setOpen(true)}>Block…</button>;
  const block = async () => {
    setBusy(true); setError(null);
    try { await api('/api/aws/blocks', { method: 'POST', body: { address, reason, days } }); setOpen(false); setReason(''); reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5 min-w-[260px]">
      <input className="input flex-1 min-w-[150px]" placeholder={`why ${address} is blocked`} aria-label="Reason" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      <select className="input" aria-label="For how long" value={String(days)} onChange={(e) => setDays(e.target.value === 'null' ? null : Number(e.target.value))}>{BLOCK_DAYS.map(([d, label]) => <option key={String(d)} value={String(d)}>{label}</option>)}</select>
      <button className="btn btn-danger !py-0.5 !px-2 !text-[11.5px]" disabled={busy || reason.trim().length < 3} onClick={block}>Block</button>
      <button className="btn !py-0.5 !px-2 !text-[11.5px]" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
      {error && <div className="basis-full"><Err error={error} /></div>}
    </div>
  );
}

// The addresses the console denies at the network ACLs. Everybody: how many. An administrator: which, since
// when and until when, who blocked each and why, on how many of the tagged ACLs the agent has it in effect, and
// Unblock; and what is denied there that the list has no record of.
function Blocked({ blocks, now, admin, reload }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  if (!blocks?.count && !blocks?.applied?.lingering?.length && !blocks?.applied?.unowned?.length && !blocks?.applied?.untagged?.length) return null;
  if (blocks.public) return <div className="mt-2 text-[12px] text-dim" data-blocked-count>{blocks.count} address{blocks.count === 1 ? '' : 'es'} blocked at the network ACLs</div>;
  const applied = blocks.applied;
  const unblock = async (b) => {
    if (!window.confirm(`Unblock ${b.address}? The agent removes its deny from every network ACL tagged for the list within a minute or two.`)) return;
    setBusy(b.address); setError(null);
    try { await api(`/api/aws/blocks/${b.address}`, { method: 'DELETE' }); reload(); } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const who = (by) => (by.worker ? `${by.worker} (triage worker)` : `${by.login}${by.token ? ' · API token' : ''}`);
  // "In place" is in effect, inbound and outbound: a deny behind a rule that allows the address does not count.
  const place = (b) => (!applied ? ['warn', 'not applied yet'] : !applied.current ? ['info', 'waiting for the agent'] : !b.acls ? ['warn', 'not in place: no tagged network ACL found']
    : [b.inPlace === b.acls ? 'ok' : 'warn', `in place on ${b.inPlace} of ${b.acls} network ACL${b.acls === 1 ? '' : 's'}`]);
  // Denies in rules 1 to 40 for an address the list never held: somebody made them by hand. One line for each address on each ACL.
  const byHand = new Map();
  for (const u of applied?.unowned || []) { const where = `${u.address} on ${u.acl} in ${u.region}`; byHand.set(where, [...(byHand.get(where) || []), `rule ${u.number} ${u.direction}`]); }
  const unowned = [...byHand].map(([where, rules]) => `${where} (${rules.join(', ')})`);
  return (
    <div className="mt-2" data-blocked>
      <div className="panel overflow-x-auto max-h-[300px]">
        <table className="grid w-full text-[12px]">
          <thead><tr><th>Blocked address ({blocks.count} of {blocks.max})</th><th>Since</th><th>Until</th><th>By</th><th>Reason</th><th>Network ACLs</th>{admin && <th />}</tr></thead>
          <tbody>{blocks.blocks.map((b) => {
            const [level, label] = place(b);
            return (
              <tr key={b.address} data-block={b.address}>
                <td className="mono">{b.address}</td>
                <td className="mono text-dim" title={clock(b.addedAt)}>{ago(b.addedAt, now)} ago</td>
                <td className="mono text-dim" title={b.expiresAt ? clock(b.expiresAt) : undefined}>{b.expiresAt ? b.expiresAt.slice(0, 10) : 'removed by hand'}</td>
                <td className="mono">{who(b.by)}</td>
                <td className="!whitespace-normal max-w-[360px] break-words">{b.reason}</td>
                <td className={`lv-${level}`}>{label}</td>
                {admin && <td className="text-right"><button className="btn !py-0.5 !px-2 !text-[11.5px]" disabled={busy === b.address} onClick={() => unblock(b)}>Unblock</button></td>}
              </tr>
            );
          })}</tbody>
        </table>
        {!blocks.blocks.length && <div className="p-3 text-dim text-[12px]">No address is blocked.</div>}
      </div>
      {applied && (applied.stale || applied.errors.length > 0 || applied.unread.length > 0 || applied.lingering.length > 0 || applied.refused.length > 0 || applied.foreign > 0) && (
        <div className="mt-1 text-[11.5px] text-dim">
          {applied.stale && <span className="lv-warn mr-3">the agent's last pass over the network ACLs was {ago(applied.at, now)} ago</span>}
          {applied.errors.length > 0 && <span className="lv-warn mr-3 mono">{applied.errors.slice(0, 6).map((e) => `${e.region}: ${e.error}`).join(' · ')}</span>}
          {applied.unread.length > 0 && <span className="lv-warn mr-3" data-unread>not read on the last pass, shown as last seen: <span className="mono">{applied.unread.join(', ')}</span></span>}
          {applied.refused.length > 0 && <span className="lv-warn mr-3">not applied, ours or protected now: <span className="mono">{applied.refused.join(', ')}</span></span>}
          {applied.lingering.length > 0 && <span className="lv-warn mr-3">unblocked and still denied: <span className="mono">{applied.lingering.join(', ')}</span></span>}
          {applied.foreign > 0 && <span>{applied.foreign} other {applied.foreign === 1 ? 'entry' : 'entries'} in rules 1 to 40 left alone</span>}
        </div>
      )}
      {applied?.untagged.length > 0 && (
        <div className="mt-1 text-[11.5px] text-dim" data-untagged>
          <span className="lv-warn">No longer tagged for the list, and still holding its denies</span> (the console can see them and cannot remove them: tag the ACL again, or delete them by hand):{' '}
          <span className="mono">{applied.untagged.slice(0, 8).map((u) => `${u.acl} in ${u.region} (${u.addresses.join(', ')})`).join(' · ')}</span>
        </div>
      )}
      {unowned.length > 0 && (
        <div className="mt-1 text-[11.5px] text-dim" data-unowned>
          <span className="lv-warn">In place, not on the list</span> (a deny the console has no record of; it stays until somebody removes it by hand, or blocks and unblocks the address here):{' '}
          <span className="mono">{unowned.slice(0, 8).join(' · ')}</span>{unowned.length > 8 ? ` and ${unowned.length - 8} more` : ''}
        </div>
      )}
      <Err error={error} />
    </div>
  );
}

function CostByService({ c, bind }) {
  const [table, setTable] = useState(false);
  const top = c.byService.slice(0, 9);
  const rest = c.byService.slice(9).reduce((a, s) => a + s.amount, 0);
  const rows = [...top.map((s) => ({ label: s.service, value: s.amount })), ...(rest > 0 ? [{ label: `Other (${c.byService.length - 9} services)`, value: rest }] : [])];
  return (
    <Section title={`Cost by service · ${c.month} to date`} right={<button className="text-dim hover:text-fg text-[11px]" onClick={() => setTable(!table)}>{table ? 'chart' : 'table'}</button>}>
      <div className="panel p-3">
        {table ? (
          <table className="grid w-full text-[12px]"><thead><tr><th>Service</th><th className="text-right">USD</th><th className="text-right">Share</th></tr></thead>
            <tbody>{c.byService.map((s) => <tr key={s.service}><td>{s.service}</td><td className="mono text-right">{usd(s.amount, 2)}</td><td className="mono text-right">{((s.amount / c.monthToDate) * 100).toFixed(1)}%</td></tr>)}</tbody></table>
        ) : (
          <HBars rows={rows} bind={bind} format={(v) => usd(v)} color={SERIES[0]}
            tip={(r) => (<><div className="text-dim mb-0.5">{r.label}</div><TipRow value={usd(r.value, 2)} label={`${((r.value / c.monthToDate) * 100).toFixed(1)}% of month to date`} /></>)} />
        )}
      </div>
    </Section>
  );
}

function DailyCost({ c, bind }) {
  const [table, setTable] = useState(false);
  const series = [{ key: 'amount', label: 'Daily cost', color: SERIES[0] }];
  return (
    <Section title="Daily cost · last 31 days" right={<button className="text-dim hover:text-fg text-[11px]" onClick={() => setTable(!table)}>{table ? 'chart' : 'table'}</button>}>
      <div className="panel p-3">
        {table ? (
          <div className="max-h-[260px] overflow-y-auto"><table className="grid w-full text-[12px]"><thead><tr><th>Day</th><th className="text-right">USD</th></tr></thead>
            <tbody>{[...c.daily].reverse().map((d) => <tr key={d.day}><td className="mono">{d.day}</td><td className="mono text-right">{usd(d.amount, 2)}</td></tr>)}</tbody></table></div>
        ) : (
          <>
            <div className="text-dim text-[11px] mb-2">Unblended, all services. The first of each month carries monthly charges (tax, support, reserved fees).</div>
            <Columns rows={c.daily} series={series} bind={bind} height={180} xLabel={(d) => d.day.slice(5)} format={(v) => usd(v)}
              tip={(d) => (<><div className="text-dim mb-0.5">{d.day}</div><TipRow value={usd(d.amount, 2)} label="spent" /></>)} />
          </>
        )}
      </div>
    </Section>
  );
}

function Instances({ inv, now }) {
  const [q, setQ] = useState('');
  const [region, setRegion] = useState('');
  const [state, setState] = useState('');
  const [network, setNetwork] = useState('');
  const net = (i) => i.tags.DashNetwork || i.tags['dashnet:network'] || '';
  const networks = useMemo(() => {
    const m = new Map();
    for (const i of inv.instances) { const n = net(i) || '(untagged)'; const e = m.get(n) || { n, count: 0, running: 0, vcpus: 0 }; e.count++; if (i.state === 'running') { e.running++; e.vcpus += i.vcpus || 0; } m.set(n, e); }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }, [inv]);
  const regions = [...new Set(inv.instances.map((i) => i.region))].sort();
  const rows = inv.instances.filter((i) => (!region || i.region === region) && (!state || i.state === state) && (!network || (net(i) || '(untagged)') === network)
    && (!q || [i.id, i.tags.Name, i.publicIp, i.privateIp, i.type, net(i)].some((v) => v && String(v).toLowerCase().includes(q.toLowerCase()))))
    .sort((a, b) => (net(a) ? 0 : 1) - (net(b) ? 0 : 1) || net(a).localeCompare(net(b)) || String(a.tags.Name || a.id).localeCompare(String(b.tags.Name || b.id), 'en', { numeric: true }));
  return (
    <Section title={`Instances (${rows.length} of ${inv.instances.length})`}>
      <div className="flex flex-wrap gap-1.5 mb-2">
        {networks.map((e) => (
          <button key={e.n} className={`tag !text-[11.5px] !px-2 !py-0.5 ${network === e.n ? '!border-accent !text-fg' : ''}`} onClick={() => setNetwork(network === e.n ? '' : e.n)}>
            {e.n} <span className="text-dim">{e.running}/{e.count} · {e.vcpus} vCPU</span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 mb-2 text-[12px]">
        <input className="input w-64" placeholder="search name, id, IP, type…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" value={region} onChange={(e) => setRegion(e.target.value)}><option value="">all regions</option>{regions.map((r) => <option key={r}>{r}</option>)}</select>
        <select className="input" value={state} onChange={(e) => setState(e.target.value)}><option value="">any state</option>{['running', 'stopped', 'pending', 'stopping'].map((s) => <option key={s}>{s}</option>)}</select>
      </div>
      <div className="panel overflow-x-auto max-h-[560px]">
        <table className="grid w-full text-[12px]">
          <thead><tr><th>Name</th><th>Network</th><th>Region / AZ</th><th>Type</th><th className="text-right">vCPU</th><th className="text-right">Memory</th><th>State</th><th>Public IP</th><th>Launched</th><th>Instance</th></tr></thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id}>
                <td className="mono max-w-[260px] truncate" title={i.tags.Name}>{i.tags.Name || '—'}</td>
                <td className="mono text-dim">{net(i) || '—'}</td>
                <td className="mono text-dim">{i.az || i.region}</td>
                <td className="mono">{i.type}{i.lifecycle === 'spot' ? <span className="tag ml-1">spot</span> : null}</td>
                <td className="mono text-right">{i.vcpus ?? '—'}</td>
                <td className="mono text-right">{i.memoryMiB ? `${(i.memoryMiB / 1024).toFixed(i.memoryMiB < 4096 ? 1 : 0)} GiB` : '—'}</td>
                <td className={STATE[i.state] || ''}>{i.state}</td>
                <td className="mono">{i.publicIp || '—'}</td>
                <td className="mono text-dim" title={i.launchTime}>{i.launchTime ? `${ago(i.launchTime, now)} ago` : '—'}</td>
                <td className="mono text-faint">{i.id}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <div className="p-4 text-dim text-center">No instances match.</div>}
      </div>
    </Section>
  );
}

function Table({ rows, cols, empty }) {
  if (!rows.length) return <div className="panel p-3 text-dim text-[12px]">{empty}</div>;
  return (
    <div className="panel overflow-x-auto max-h-[300px]">
      <table className="grid w-full text-[12px]">
        <thead><tr>{cols.map(([h, , align]) => <th key={h} className={align === 'right' ? 'text-right' : ''}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{cols.map(([h, f, align]) => <td key={h} className={align === 'right' ? 'text-right' : ''}>{f(r)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}
