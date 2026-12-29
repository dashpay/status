import { useEffect, useState } from 'react';
import { ago, api, clock, useNow, useResource, useSession } from '../lib.js';
import { Dot, Empty, Err, Section, Stat } from '../ui.jsx';

// Triage (server/triage.js): what monitoring reports, sorted by whether anybody
// needs to hear about it. New incidents wake the triage worker; what somebody
// filed as known, and what follows from it, stays out of the way.
const STATE = { new: ['New', 'lv-warn'], worse: ['Changed since', 'lv-warn'], working: ['Being fixed', 'lv-deploying'], fixed: ['Fixed · checking', 'lv-ok'],
  needs_you: ['Needs you', 'lv-down'], noted: ['Looked at', 'text-dim'], ended: ['Ended', 'text-dim'] };
const SEVERITY = { critical: ['down', 'critical'], warning: ['warn', 'warning'], info: ['info', 'informational'] };
const MODE_LABEL = { mute: 'Mute', observe: 'Observe', repair: 'Repair' };
const MODE_COLOR = { mute: 'text-dim', observe: 'lv-info', repair: 'lv-ok' };
// Top to bottom: what needs a person, what is waiting for the worker, what it is doing.
const ORDER = ['needs_you', 'worse', 'new', 'working', 'fixed', 'noted'];

function Severity({ level }) {
  const [dot, title] = SEVERITY[level] || SEVERITY.info;
  return <Dot level={dot} title={title} className="mr-2 align-middle" />;
}

function Fault({ issue }) {
  return <li className="break-words">
    <Severity level={issue.severity} />{issue.title}
    <span className="text-dim"> · {[issue.target, issue.scope !== issue.target ? issue.scope : null].filter(Boolean).join(' · ')}</span>
    {issue.detail && <span> · {issue.detail}</span>}
    {issue.link && <> · <a className="link" href={issue.link} target="_blank" rel="noreferrer noopener">run ↗</a></>}
    {issue.apart && <span className="lv-info"> · this node is set apart: looked at, never repaired</span>}
    {issue.filed ? <span className="text-dim"> · filed as known; reads worse while it is held</span>
      : issue.outgrown && <span className="lv-warn"> · worse than when it was filed as known</span>}
  </li>;
}

// "This is known" for one incident: a reason, and how much it takes with it.
function FileKnown({ incident, known, reload }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [wide, setWide] = useState(false);
  const [standing, setStanding] = useState(false);
  const [under, setUnder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async (path, method, body) => {
    setBusy(true); setError(null);
    try { await api(path, { method, body }); setOpen(false); setReason(''); reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!open) return <button className="btn" onClick={() => setOpen(true)} data-known-open>Known…</button>;
  return <div className="bg-panel-2 border border-line rounded p-3 space-y-2" data-known-form>
    <label className="label block" htmlFor={`reason-${incident.id}`}>Why is this known?</label>
    <input id={`reason-${incident.id}`} className="input w-full" maxLength={500} placeholder="What it is and why nothing needs doing" value={reason} onChange={(e) => setReason(e.target.value)} />
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px]">
      {incident.canWiden && <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={wide} onChange={(e) => setWide(e.target.checked)} />and whatever else it causes on {incident.title}</label>}
      <label className="inline-flex items-center gap-1.5" title="Otherwise the entry is dropped once nothing has matched it for a day, and the same fault is new again"><input type="checkbox" checked={standing} onChange={(e) => setStanding(e.target.checked)} />keep after it recovers</label>
    </div>
    <div className="flex flex-wrap gap-2 items-center">
      <button className="btn btn-primary" disabled={busy || reason.trim().length < 3} onClick={() => run('/api/remediation/known', 'POST', { incident: incident.id, reason, wide, standing })}>File as known</button>
      {!!known.length && <>
        <span className="text-dim text-[12px]">or it follows from</span>
        <select className="input" aria-label="Known entry this follows from" value={under} onChange={(e) => setUnder(e.target.value)}>
          <option value="">choose…</option>
          {known.map((k) => <option key={k.id} value={k.id}>{k.title}</option>)}
        </select>
        <button className="btn" disabled={busy || !under} onClick={() => run(`/api/remediation/known/${under}`, 'PATCH', { incident: incident.id, wide })}>Put under it</button>
      </>}
      <button className="btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
    </div>
    <Err error={error} />
  </div>;
}

function Incident({ item, known, now, admin, reload }) {
  const [label, color] = STATE[item.state] || STATE.new, l = item.ledger;
  const faults = item.issues.length, held = item.held?.length || 0;
  // What the worker is told of repair. An incident of a network with nodes set
  // apart is told two things, and which of them counts depends on the worker
  // that reads it, which this page cannot know: `apart.fixing` for a worker
  // that leaves those nodes out, and `fixing`, always off there, for one that
  // knows nothing of them. So both are said, each with whom it is for. They
  // differ only when the rest may be repaired (`split`).
  const apart = item.apart || null, split = apart?.fixing === 'on';
  const nodeText = (n) => `${n.node} (${n.known === false ? 'names no known node' : n.mode}${n.until ? `, until ${clock(n.until)}` : ''})`;
  return <details className="panel group" data-incident={item.id}>
    <summary className="cursor-pointer list-none p-3 flex flex-wrap items-start gap-3">
      <span className={`tag shrink-0 ${color}`}>{label}</span>
      <div className="min-w-0 flex-1 basis-52">
        <div className="font-semibold break-words">
          <Severity level={item.severity} />{item.title}
          <span className="text-dim font-normal"> · {item.kind}{faults !== 1 && !(held && !faults) ? ` · ${faults} faults` : ''}{held ? ` · ${held} held` : ''}</span>
          {split ? <>
            <span className="tag ml-2 font-normal lv-ok" data-fixing-rest title={item.policy ? `Policy: ${item.policy.key} (${item.policy.configured} via ${item.policy.source})` : undefined}>repair on for the rest, for a worker that leaves the nodes set apart out</span>
            <span className="tag ml-2 font-normal text-dim" data-fixing-plain>observe for a worker that does not</span>
          </> : item.fixing && <span className={`tag ml-2 font-normal ${item.fixing === 'on' ? 'lv-ok' : 'text-dim'}`} title={item.policy ? `Policy: ${item.policy.key} (${item.policy.configured} via ${item.policy.source})` : undefined}>{item.fixing === 'on' ? 'repair on' : 'observe'}</span>}
        </div>
        {l?.summary ? <p className="text-[12px] mt-1 break-words">{l.summary}</p>
          : <p className="text-[12px] text-dim mt-1 break-words">{item.issues.slice(0, 3).map((i) => [i.target, i.detail || i.title].filter(Boolean).join(': ')).join(' · ')}{faults > 3 ? ` · and ${faults - 3} more` : ''}</p>}
        {item.clearSince && <p className="text-[12px] lv-ok mt-1" title={clock(item.clearSince)}>Monitoring sees no fault since {ago(item.clearSince, now)} ago; it closes after an hour clear.</p>}
      </div>
      <div className="text-[11px] text-dim shrink-0 text-right">
        <div title={clock(item.openedAt)}>Open for {ago(item.openedAt, now)}</div>
        {l && <div className="mt-1" title={clock(l.at)}>{l.by} · {ago(l.at, now)} ago</div>}
        <div className="mt-2 group-open:hidden">Details ↓</div><div className="mt-2 hidden group-open:block">Details ↑</div>
      </div>
    </summary>
    <div className="border-t border-line px-3 py-3 text-[12px] space-y-3">
      {faults ? <ul className="space-y-1">{item.issues.map((i) => <Fault key={i.id} issue={i} />)}</ul> : !held && <p className="text-dim">No fault of this incident is open right now.</p>}
      {held > 0 && <div data-incident-held><div className="label mb-1">Held for a change in progress · not counted until it ends</div><ul className="space-y-1">{item.held.map((i) => <Fault key={i.id} issue={i} />)}</ul></div>}
      {apart && <p className="text-dim break-words" data-incident-apart>
        Set apart on this network: {apart.nodes.map(nodeText).join(', ')}. The triage worker is told two things about this incident and goes by one of them.
        {' '}A worker that leaves these nodes out goes by <span className="mono">apart.fixing</span>, which is <b>{apart.fixing}</b>: {split ? 'it repairs the rest and changes nothing on these nodes' : 'it looks and repairs nothing'}.
        {' '}A worker that knows nothing of nodes set apart goes by <span className="mono">fixing</span>, which is <b>{item.fixing}</b>: it repairs nothing on this network{split ? ', the rest included, for as long as a node here is set apart' : ''}.
      </p>}
      {l && <p className="text-dim">{STATE[l.state]?.[0] || l.state} since {clock(l.since || l.at)}{l.slack ? ' · reported in Slack' : ''}{l.thread ? ` · worker thread ${l.thread}` : ''}{l.revision < item.revision ? ' · the incident got worse, or something else failed, after this report' : ''}</p>}
      {admin && (faults > 0 || item.held?.some((i) => !i.filed)) && <FileKnown incident={item} known={known} reload={reload} />}
      <div className="mono text-[10px] text-dim break-all">Incident {item.id} · revision {item.revision} · {item.seen} fault{item.seen === 1 ? '' : 's'} seen in all{item.policy ? ` · policy ${item.policy.key}=${item.policy.effective} (${item.policy.source})` : ''}</div>
    </div>
  </details>;
}

function Known({ entry, now, admin, reload }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const remove = async () => {
    if (!window.confirm(`Remove "${entry.title}" from the known list? Whatever it still matches becomes new, and the triage worker is woken for it.`)) return;
    setBusy(true); setError(null);
    try { await api(`/api/remediation/known/${entry.id}`, { method: 'DELETE' }); reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const open = entry.issues.length, follows = entry.expected.length;
  const pattern = (p) => [p.domain, p.scope, p.target, p.code, p.name].filter((v) => v !== undefined).join(' / ');
  return <details className="panel group" data-known={entry.id}>
    <summary className="cursor-pointer list-none p-3 flex flex-wrap items-start gap-3">
      <span className="tag shrink-0 text-dim">Known</span>
      <div className="min-w-0 flex-1 basis-52">
        <div className="font-semibold break-words">{entry.title}</div>
        <p className="text-[12px] mt-1 break-words">{entry.reason}</p>
      </div>
      <div className="text-[11px] text-dim shrink-0 text-right">
        <div>{open ? `${open} open now` : 'nothing open now'}{follows ? ` · ${follows} expected` : ''}</div>
        <div className="mt-1" title={clock(entry.at)}>{entry.by} · {ago(entry.at, now)} ago</div>
        <div className="mt-1">{entry.standing ? 'kept' : entry.idleSince ? `lapses ${ago(entry.idleSince, now)} into a day idle` : 'until it has been gone a day'}{entry.until ? ` · until ${clock(entry.until)}` : ''}</div>
      </div>
    </summary>
    <div className="border-t border-line px-3 py-3 text-[12px] space-y-3">
      {open > 0 && <ul className="space-y-1">{entry.issues.map((i) => <Fault key={i.id} issue={i} />)}</ul>}
      {follows > 0 && <div><div className="label mb-1">Expected because of it</div><ul className="space-y-1">{entry.expected.map((i) => <Fault key={i.id} issue={i} />)}</ul></div>}
      <div className="text-dim"><div className="label mb-1">Matches</div>
        <ul className="mono text-[11px] space-y-0.5 break-all">{entry.match.map((p, i) => <li key={`m${i}`}>{pattern(p)} <span className="text-dim">· up to {p.severity}</span></li>)}
          {entry.covers.map((p, i) => <li key={`c${i}`}>{pattern(p)} <span className="text-dim">· expected · up to {p.severity}</span></li>)}</ul></div>
      {admin && <div className="flex flex-wrap gap-2 items-center"><button className="btn btn-danger" disabled={busy} onClick={remove}>Remove</button><Err error={error} /></div>}
    </div>
  </details>;
}

// A pile nobody acts on: held for an operation, muted by policy, informational,
// or (without an account) anything at all, as counts.
function Groups({ groups }) {
  return <div className="panel divide-y divide-line">{groups.map((g) => <details key={g.key} className="group">
    <summary className={`list-none px-3 py-2 flex flex-wrap items-center gap-3 text-[12px] ${g.issues ? 'cursor-pointer' : ''}`}>
      <span className="min-w-0 flex-1 break-words"><Severity level={g.severity} />{g.title} <span className="text-dim">· {g.kind}</span></span>
      <span className="mono text-dim">{g.issues ? g.issues.length : g.count}</span>
    </summary>
    {g.issues && <ul className="px-3 pb-3 text-[12px] space-y-1">{g.issues.map((i) => <Fault key={i.id} issue={i} />)}</ul>}
  </details>)}</div>;
}

// Whether the master switch is on. `master` is the switch itself; `fixing` at
// the top of the answer is "off" while any open incident may not be repaired
// (it is what a worker without the policy goes by), and is all a visitor
// without an account is given.
const switchOn = (data) => (data.master ?? data.fixing) === 'on';

// Master repair switch: flipping it off drops every `repair` target to
// `observe` without discarding per-target scopes.
function Switch({ data, reload, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const on = switchOn(data);
  const flip = async () => {
    if (!window.confirm(on ? 'Switch agent repair off? Your per-target selections are kept, muted targets stay muted, and nothing is repaired until switched back on. A repair already running finishes.'
      : 'Switch agent repair on? Targets set to Repair below will then allow autonomous repairs; targets set to Observe stay read-only.')) return;
    setBusy(true); setError(null);
    try { const r = await api('/api/remediation/dispatch', { method: 'POST', body: { enabled: !on } }); if (r?.control) onSaved?.(r.control); reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return <><button className={`btn ${on ? 'btn-danger' : 'btn-primary'}`} disabled={busy} onClick={flip} data-repair-switch>{on ? 'Switch off' : 'Switch on'}</button><Err error={error} /></>;
}

// Segmented Mute / Observe / Repair selector for one policy key or default.
// `modes`: what the row can be set to (a node's row has no Repair).
function ModeRow({ label, sub, subClass = 'text-dim', value, inherited, masterOn, busy, onChange, testKey, modes = ['mute', 'observe', 'repair'] }) {
  const effective = value ?? inherited;
  const options = inherited ? [null, ...modes] : modes;
  const activeStyle = (m) => {
    if (m === 'repair') return masterOn ? 'border-ok/60 bg-[#12261a] lv-ok' : 'border-warn/60 bg-[#231d0e] lv-warn';
    if (m === 'mute') return 'border-line-2 bg-[#1a2029] text-dim';
    if (m === 'observe') return 'border-info/60 bg-[#141f2d] lv-info';
    return 'border-line-2 bg-panel text-dim';
  };
  return <div className="flex flex-wrap items-center justify-between gap-2 py-1.5" data-policy-row={testKey}>
    <div className="min-w-0">
      <div className="font-medium break-words">{label}</div>
      {sub && <div className={`text-[11px] break-words ${subClass}`}>{sub}</div>}
    </div>
    <div className="inline-flex flex-wrap items-center gap-1 shrink-0">
      {options.map((m) => {
        const selected = value === m;
        const text = m === null ? `Inherit (${MODE_LABEL[inherited]})` : MODE_LABEL[m];
        return <button key={m ?? 'inherit'} type="button" disabled={busy}
          onClick={() => !selected && onChange(m)}
          className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer transition-colors ${selected ? `${activeStyle(m)} font-medium` : 'border-line bg-bg text-dim hover:border-line-2 hover:text-fg'}`}
          aria-pressed={selected}
          title={m === 'repair' && !masterOn ? 'Saved as Repair; takes effect when the master switch is ON' : undefined}>
          {text}
        </button>;
      })}
      <span className={`mono text-[10px] ml-1.5 w-14 text-right ${effective === 'repair' && !masterOn ? 'lv-warn' : MODE_COLOR[effective]}`}>
        {effective === 'repair' && !masterOn ? 'paused' : effective}
      </span>
    </div>
  </div>;
}

// The row of one node of a network (`network:<network>:node:<node>`).
const NODE_ROW = /^network:([^:]+):node:([^:]+)$/;
const NODE_MODES = ['mute', 'observe'];

// `unknown`: the keys of the rows of nodes that name no node the console knows
// (`known: false` in the answer's `apart`). They set nothing apart.
function summarizePolicy(policy, masterOn, unknown = new Set()) {
  const defaults = policy?.defaults || {}, targets = policy?.targets || {};
  // `held`: the networks with a node set apart, muted ones included. What is
  // said of repair there holds for a worker that leaves such nodes out only.
  const repairing = [], muted = [], apart = [], nameless = [], held = new Set();
  for (const [k, v] of Object.entries(defaults)) {
    if (v === 'repair') repairing.push(`all ${k}s`);
    else if (v === 'mute') muted.push(`all ${k}s`);
  }
  for (const [k, v] of Object.entries(targets)) {
    const node = NODE_ROW.exec(k);
    // A node at Observe is said too: it is what a repair of its network leaves out.
    if (node) {
      (unknown.has(k) ? nameless : v === 'mute' ? muted : apart).push(`${node[1]}/${node[2]}`);
      if (!unknown.has(k)) held.add(node[1]);
      continue;
    }
    const short = k.replace(/^network:/, '').replace(/^ci:/, 'ci/').replace(/^aws:/, 'aws/').replace(/^website:/, 'site/').replace(/^maintenance:/, 'rel/');
    if (v === 'repair') repairing.push(short);
    else if (v === 'mute') muted.push(short);
  }
  return { repairing, muted, apart, nameless, held: [...held].sort(), masterOn };
}
const unknownRows = (data) => new Set((data.apart || []).filter((n) => n.known === false).map((n) => n.key));

// The nodes of one network that have a row of their own, and a line to give
// one to another node: Observe (its faults are looked at, nothing is changed
// on it) or Mute, with an end time if it is for a while. Such a row only takes
// away from what the network's row allows; "Inherit" clears it. A row whose
// node the console does not know (any more) stays listed and says so: it sets
// nothing apart until a node of that name is there.
function NodeRows({ network, inherited, targets, until, unknown, masterOn, busy, patch }) {
  const [node, setNode] = useState('');
  const [mode, setMode] = useState('observe');
  const [end, setEnd] = useState('');
  const prefix = `network:${network.name}:node:`;
  const rows = Object.keys(targets).filter((k) => k.startsWith(prefix) && NODE_ROW.test(k)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const free = (network.nodes || []).filter((n) => !Object.hasOwn(targets, prefix + n));
  // The end time is typed and shown in UTC, like every time on this page.
  const typed = end.length === 16 ? `${end}:00Z` : `${end}Z`;
  const ends = end && Number.isFinite(Date.parse(typed)) ? new Date(typed).toISOString() : null;
  // What was chosen stays in the form until the console has taken it: a refusal leaves it there to correct.
  const add = async () => {
    if (await patch({ targets: { [prefix + node]: mode }, ...(ends ? { until: { [prefix + node]: ends } } : {}) })) { setNode(''); setEnd(''); }
  };
  const where = network.displayName || network.name;
  return <>
    {rows.map((k) => <ModeRow key={k} testKey={k} label={`↳ ${k.slice(prefix.length)}`} subClass={unknown.has(k) ? 'lv-warn' : undefined}
      sub={`${k} · ${unknown.has(k) ? `names no node the console knows on ${where}: it sets nothing apart` : `left out of repairs on ${where}`}${until[k] ? ` · until ${clock(until[k])}` : ''}`}
      modes={NODE_MODES} value={targets[k]} inherited={inherited} masterOn={masterOn} busy={busy} onChange={(m) => patch({ targets: { [k]: m } })} />)}
    {free.length > 0 && <div className="flex flex-wrap items-center gap-1.5 py-1.5 text-[11px]" data-node-add={network.name}>
      <span className="text-dim">↳ one node of {network.displayName || network.name}</span>
      <select className="input" aria-label={`Node of ${network.name}`} value={node} onChange={(e) => setNode(e.target.value)}>
        <option value="">choose…</option>
        {free.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
      <select className="input" aria-label={`Mode for the node of ${network.name}`} value={mode} onChange={(e) => setMode(e.target.value)}>
        <option value="observe">Observe</option>
        <option value="mute">Mute</option>
      </select>
      <label className="inline-flex items-center gap-1 text-dim" title="Optional. From then on the row is not in force and the node goes by its network's row again">until (UTC)
        <input type="datetime-local" className="input" aria-label={`End time for the node of ${network.name}`} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      <button type="button" className="btn" disabled={busy || !node || (!!end && !ends)} onClick={add}>Set</button>
    </div>}
  </>;
}

function PolicyControls({ data, reload, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const policy = data.control?.policy || { defaults: {}, targets: {} };
  const defaults = { network: 'observe', devnet: 'observe', ci: 'observe', aws: 'observe', website: 'observe', maintenance: 'observe', ...policy.defaults };
  const targets = policy.targets || {}, until = policy.until || {};
  const catalog = data.catalog || { networks: [], ciHosts: [], ciRepos: [], websites: ['www.dash.org'], awsAlarms: [] };
  const masterOn = switchOn(data);

  // True when the console took the change.
  const patch = async (body) => {
    setBusy(true); setError(null);
    try { const r = await api('/api/remediation/policy', { method: 'PATCH', body }); if (r?.control) onSaved?.(r.control); reload(); return true; } catch (e) { setError(e); return false; } finally { setBusy(false); }
  };
  const unknown = unknownRows(data);
  const setDefault = (k, mode) => patch({ defaults: { [k]: mode } });
  const setTarget = (k, mode) => patch({ targets: { [k]: mode } });
  const val = (k) => (Object.hasOwn(targets, k) ? targets[k] : null);
  const eff = (k, fallback) => (Object.hasOwn(targets, k) ? targets[k] : fallback);

  // Track which configured target keys are shown in the structured sections so
  // any saved override for a deleted devnet or custom alarm stays visible and removable.
  const shown = new Set(['ci:host', 'ci:queue', 'ci:job', 'aws:alarm', 'aws:health', 'aws:egress', 'aws:idle', 'aws:monitor', 'website:pages', 'website:monitor', 'maintenance:platform', 'maintenance:core', 'maintenance:tenderdash']);
  for (const n of catalog.networks) shown.add(`network:${n.name}`);
  // The rows of single nodes are listed under their network, whether or not the node is still there.
  for (const k of Object.keys(targets)) { const node = NODE_ROW.exec(k); if (node && shown.has(`network:${node[1]}`)) shown.add(k); }
  for (const h of catalog.ciHosts) shown.add(`ci:host:${h.id}`);
  for (const r of catalog.ciRepos) { shown.add(`ci:queue:${r}`); shown.add(`ci:job:${r}`); }
  for (const s of catalog.websites) shown.add(`website:${s}`);
  for (const a of catalog.awsAlarms) shown.add(`aws:alarm:${a}`);
  const extra = Object.entries(targets).filter(([k]) => !shown.has(k)).sort(([a], [b]) => a.localeCompare(b));

  const mainNets = catalog.networks.filter((n) => n.chainType !== 'devnet');
  const devnets = catalog.networks.filter((n) => n.chainType === 'devnet');

  return <div className="border-t border-line mt-3 pt-3 space-y-4" data-policy-controls>
    <p className="text-dim text-[11px]">
      <b>Mute</b> hides faults from Slack and agent triage (kept under Muted below). <b>Observe</b> alerts and diagnoses read-only. <b>Repair</b> allows autonomous fixes when the master switch is ON.
      One node of a network can be set to Observe or Mute by itself: the rest of its network goes by the network&apos;s row, and that node is left out of every repair there.
    </p>
    <Err error={error} />

    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="bg-panel-2 border border-line rounded p-3 divide-y divide-line">
        <div className="label pb-1.5">Networks</div>
        {mainNets.map((n) => {
          // Mainnet is repaired only when Repair is chosen on its own row: it
          // inherits Mute or Observe, never Repair.
          const mainnet = n.chainType === 'mainnet' || n.name === 'mainnet';
          const inherited = mainnet && defaults.network === 'repair' ? 'observe' : defaults.network;
          return <div key={n.name}>
            <ModeRow testKey={`network:${n.name}`} label={n.displayName || n.name} sub={`network:${n.name}${mainnet ? ' · repair only when chosen here' : ''}`}
              value={val(`network:${n.name}`)} inherited={inherited} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`network:${n.name}`, m)} />
            <NodeRows network={n} inherited={eff(`network:${n.name}`, inherited)} targets={targets} until={until} unknown={unknown} masterOn={masterOn} busy={busy} patch={patch} />
          </div>;
        })}
        {devnets.map((n) => <div key={n.name}>
          <ModeRow testKey={`network:${n.name}`} label={n.displayName || n.name} sub={`devnet · network:${n.name}`}
            value={val(`network:${n.name}`)} inherited={defaults.devnet} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`network:${n.name}`, m)} />
          <NodeRows network={n} inherited={eff(`network:${n.name}`, defaults.devnet)} targets={targets} until={until} unknown={unknown} masterOn={masterOn} busy={busy} patch={patch} />
        </div>)}
        <ModeRow testKey="default:devnet" label="New / unlisted devnets" sub="Default for newly created devnets"
          value={defaults.devnet} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('devnet', m)} />
        <ModeRow testKey="default:network" label="Other networks (default)" sub="Fallback for non-devnet networks"
          value={defaults.network} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('network', m)} />
      </div>

      <div className="bg-panel-2 border border-line rounded p-3 divide-y divide-line">
        <div className="label pb-1.5">CI</div>
        <ModeRow testKey="default:ci" label="CI default" sub="Fallback for hosts, queues and jobs"
          value={defaults.ci} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('ci', m)} />
        <ModeRow testKey="ci:host" label="CI runner hosts (all)" sub="Disk, memory, offline runners, stale reporter · set to Observe or Mute, a job that fails on one of these hosts is looked at only"
          value={val('ci:host')} inherited={defaults.ci} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('ci:host', m)} />
        {catalog.ciHosts.map((h) => <ModeRow key={h.id} testKey={`ci:host:${h.id}`} label={`↳ ${h.label}`} sub={`ci:host:${h.id}`}
          value={val(`ci:host:${h.id}`)} inherited={eff('ci:host', defaults.ci)} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`ci:host:${h.id}`, m)} />)}
        <ModeRow testKey="ci:queue" label="CI queues (all)" sub="Jobs waiting for runners · queue monitor"
          value={val('ci:queue')} inherited={defaults.ci} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('ci:queue', m)} />
        {catalog.ciRepos.map((r) => <ModeRow key={`q:${r}`} testKey={`ci:queue:${r}`} label={`↳ Queue · ${r}`}
          value={val(`ci:queue:${r}`)} inherited={eff('ci:queue', defaults.ci)} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`ci:queue:${r}`, m)} />)}
        <ModeRow testKey="ci:job" label="CI failing jobs (all)" sub="Repeated workflow job failures"
          value={val('ci:job')} inherited={defaults.ci} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('ci:job', m)} />
        {catalog.ciRepos.map((r) => <ModeRow key={`j:${r}`} testKey={`ci:job:${r}`} label={`↳ Jobs · ${r}`}
          value={val(`ci:job:${r}`)} inherited={eff('ci:job', defaults.ci)} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`ci:job:${r}`, m)} />)}
      </div>

      <div className="bg-panel-2 border border-line rounded p-3 divide-y divide-line">
        <div className="label pb-1.5">AWS</div>
        <ModeRow testKey="default:aws" label="AWS default" sub="Fallback for all AWS signals"
          value={defaults.aws} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('aws', m)} />
        <ModeRow testKey="aws:alarm" label="CloudWatch alarms" sub="Disk, CPU and custom alarms"
          value={val('aws:alarm')} inherited={defaults.aws} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('aws:alarm', m)} />
        {catalog.awsAlarms.map((a) => <ModeRow key={a} testKey={`aws:alarm:${a}`} label={`↳ ${a}`} sub="Active alarm override"
          value={val(`aws:alarm:${a}`)} inherited={eff('aws:alarm', defaults.aws)} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`aws:alarm:${a}`, m)} />)}
        <ModeRow testKey="aws:health" label="Instance health & events" sub="Impaired EC2 hosts, scheduled maintenance"
          value={val('aws:health')} inherited={defaults.aws} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('aws:health', m)} />
        <ModeRow testKey="aws:egress" label="Data transfer out" sub="A network sending more than its baseline · repair only when chosen here"
          value={val('aws:egress')} inherited={defaults.aws === 'repair' ? 'observe' : defaults.aws} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('aws:egress', m)} />
        <ModeRow testKey="aws:idle" label="Unused resources" sub="Unattached volumes and idle Elastic IPs"
          value={val('aws:idle')} inherited={defaults.aws} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('aws:idle', m)} />
        <ModeRow testKey="aws:monitor" label="AWS collection" sub="Stale or failed AWS collector"
          value={val('aws:monitor')} inherited={defaults.aws} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('aws:monitor', m)} />
      </div>

      <div className="bg-panel-2 border border-line rounded p-3 divide-y divide-line">
        <div className="label pb-1.5">Websites & release tasks</div>
        <ModeRow testKey="default:website" label="Websites default" sub="Fallback for website checks"
          value={defaults.website} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('website', m)} />
        <ModeRow testKey="website:pages" label="Page checks (all sites)" sub="Reachability and page shape checks"
          value={val('website:pages')} inherited={defaults.website} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('website:pages', m)} />
        {catalog.websites.map((s) => <ModeRow key={s} testKey={`website:${s}`} label={`↳ ${s}`}
          value={val(`website:${s}`)} inherited={eff('website:pages', defaults.website)} masterOn={masterOn} busy={busy} onChange={(m) => setTarget(`website:${s}`, m)} />)}
        <ModeRow testKey="website:monitor" label="Website collector (status host)" sub="Timer / probe freshness on the status host"
          value={val('website:monitor')} inherited={defaults.website} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('website:monitor', m)} />
        <ModeRow testKey="default:maintenance" label="Release tasks default" sub="dash-network-go compatibility tasks"
          value={defaults.maintenance} inherited={null} masterOn={masterOn} busy={busy} onChange={(m) => setDefault('maintenance', m)} />
        <ModeRow testKey="maintenance:platform" label="↳ Platform releases"
          value={val('maintenance:platform')} inherited={defaults.maintenance} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('maintenance:platform', m)} />
        <ModeRow testKey="maintenance:core" label="↳ Dash Core releases"
          value={val('maintenance:core')} inherited={defaults.maintenance} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('maintenance:core', m)} />
        <ModeRow testKey="maintenance:tenderdash" label="↳ Tenderdash releases"
          value={val('maintenance:tenderdash')} inherited={defaults.maintenance} masterOn={masterOn} busy={busy} onChange={(m) => setTarget('maintenance:tenderdash', m)} />
      </div>
    </div>

    {!!extra.length && <div className="bg-panel-2 border border-line rounded p-3 divide-y divide-line">
      <div className="label pb-1.5">Saved overrides for inactive targets</div>
      {extra.map(([k, m]) => <div key={k} className="flex items-center justify-between gap-2 py-1.5 text-[12px]">
        <span className="mono">{k} <span className={MODE_COLOR[m]}>({m})</span></span>
        <button type="button" className="btn" disabled={busy} onClick={() => setTarget(k, null)}>Clear</button>
      </div>)}
    </div>}
  </div>;
}

export default function Remediation() {
  const session = useSession();
  const { data: fetched, error, reload } = useResource(`/api/remediation/triage?view=${session.admin ? 'admin' : 'public'}`, (type) => type === 'remediation');
  const [scopesOpen, setScopesOpen] = useState(false);
  // What the console answered to the last save here (the switch or a row of
  // the scopes). It is shown at once and stands until the page's own answer is
  // as new: a click must not look ignored while that answer is on its way.
  const [saved, setSaved] = useState(null);
  const now = useNow(1000);
  useEffect(() => { const timer = setInterval(reload, 15_000); return () => clearInterval(timer); }, [reload]);
  const data = fetched?.counts && saved && saved.seq >= (fetched.control?.seq ?? 0) ? { ...fetched, control: saved, master: saved.dispatch } : fetched;
  if (!data?.counts) return <div className="pt-5"><h1 className="text-xl font-semibold">Faults and triage</h1><div className="mt-4">{error ? <Err error={error} /> : <Empty>Loading triage…</Empty>}</div></div>;
  const c = data.counts, on = switchOn(data), admin = !!session.admin && !data.public;
  const incidents = [...data.incidents].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
  const waiting = incidents.filter((i) => ['new', 'worse'].includes(i.state)), yours = incidents.filter((i) => i.state === 'needs_you');
  const active = incidents.filter((i) => ['working', 'fixed', 'noted'].includes(i.state));
  const worker = data.worker?.seenAt;
  const policySum = admin ? summarizePolicy(data.control?.policy, on, unknownRows(data)) : null;
  const mutedCount = c.muted || 0;
  return <div className="pt-5">
    <div className="flex items-start justify-between gap-3 flex-wrap">
      <div><h1 className="text-xl font-semibold">Faults and triage</h1>
        <p className="text-dim text-[12px] mt-1">Networks, CI, AWS and websites · what is new, what is being done about it, and what is already known</p></div>
      <button className="btn" onClick={reload}>Refresh</button>
    </div>
    <div className="mt-4"><Err error={error} /></div>
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 mt-3" data-triage-summary>
      <Stat label="New" value={c.new} level={c.new ? 'warn' : 'ok'} sub={c.new ? 'not looked at yet' : 'nothing new'} />
      <Stat label="Needs you" value={data.public ? '—' : c.needsYou} level={c.needsYou ? 'down' : undefined} sub="the agent could not" />
      <Stat label="Being fixed" value={data.public ? '—' : c.working + c.fixed} level={c.working ? 'deploying' : undefined} sub={c.fixed ? `${c.fixed} fixed, being checked` : 'by the agent'} />
      <Stat label="Known" value={c.known} sub="filed with a reason" />
      <Stat label="Expected" value={c.expected} sub="follows from a known one" />
      <Stat label="Held · muted · review" value={`${c.held} · ${mutedCount} · ${c.review}`} sub="ops · policy · info" />
    </div>
    <div className={`panel mt-3 px-3 py-3 text-[12px] ${data.stale ? 'border-warn/50' : ''}`} role="status">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="font-semibold">Agent repair: <span className={on ? 'lv-ok' : 'text-dim'}>{on ? 'switched on' : 'switched off'}</span></span>
        {admin && <Switch data={data} reload={reload} onSaved={setSaved} />}
        {admin && <button type="button" className="btn" onClick={() => setScopesOpen((v) => !v)} data-scopes-toggle>{scopesOpen ? 'Hide scopes' : 'Configure scopes…'}</button>}
        <span className="text-dim">
          {admin ? (on
            ? (policySum.repairing.length ? `Repairing: ${policySum.repairing.join(', ')}.` : 'Master switch is ON, but no targets are set to Repair yet.')
            : (policySum.repairing.length ? `Paused (${policySum.repairing.join(', ')} ready when switched on).` : 'New incidents are looked at and announced read-only.'))
            : (on ? 'New incidents are looked at, repaired where allowed, and reported otherwise.' : 'New incidents are still looked at and announced. Nothing is repaired without a person.')}
          {admin && policySum.muted.length > 0 && ` Muted: ${policySum.muted.join(', ')}.`}
          {admin && policySum.apart.length > 0 && ` Nodes set apart, looked at only: ${policySum.apart.join(', ')}.`}
          {admin && policySum.held.length > 0 && <span data-policy-held> With a node set apart, {policySum.held.join(', ')} is repaired only by a triage worker that leaves such nodes out; one that knows nothing of them repairs nothing there.</span>}
          {admin && policySum.nameless.length > 0 && <span className="lv-warn" data-policy-nameless> Rows that name no node the console knows, and set nothing apart: {policySum.nameless.join(', ')}.</span>}
        </span>
      </div>
      <p className="mt-2 text-dim">
        <span title={clock(data.generatedAt)}>{c.faults} open fault{c.faults === 1 ? '' : 's'} · monitoring updated {ago(data.generatedAt, now)} ago</span>
        {c.settling > 0 && <span title={`A fault counts once it has lasted ${Math.round(data.settleSeconds / 60)} minutes without a break: one failed sample of a probe is not an incident`} data-settling> · {c.settling} seen for under {Math.round(data.settleSeconds / 60)} min, not counted yet</span>}
        {!data.public && <span title={worker ? clock(worker) : undefined}> · triage worker {worker ? `last asked ${ago(worker, now)} ago` : 'has not asked since the console started'}</span>}
        {admin && data.control?.updatedAt && <span title={clock(data.control.updatedAt)}> · switch changed {ago(data.control.updatedAt, now)} ago{data.control.updatedBy ? ` by ${data.control.updatedBy}` : ''}{data.control.updatedVia ? ` via API token ${data.control.updatedVia}` : ''}</span>}
      </p>
      {data.stale && <p className="mt-2 lv-warn">Monitoring is stale or unavailable: this is the last list it produced, and nothing is opened, closed or announced until it reports again.</p>}
      {data.public && <p className="mt-2 text-dim">Public view: counts by network and area. Hosts, reasons and reports are for signed-in administrators.</p>}
      {admin && !!data.control?.damaged?.length && <p className="mt-2 lv-warn" data-policy-damaged>The policy file has entries that cannot be read ({data.control.damaged.join(', ')}). Repair stays off until the policy is saved again; saving it drops those entries and keeps the rest.</p>}
      {admin && !!data.control?.expired?.length && <p className="mt-2 text-dim" data-policy-expired>Ended at the time set for them and no longer in force: {data.control.expired.join(', ')}. These nodes go by their network's row again.</p>}
      {admin && scopesOpen && <PolicyControls data={data} reload={reload} onSaved={setSaved} />}
    </div>
    {!!data.maintenance?.length && <div className="panel mt-3 p-3 text-[12px]" data-operation-maintenance><b>Operation maintenance</b> · {data.maintenance.map((m) => m.network).join(', ')}. Expected downtime stays visible; faults on these networks are held, not announced or repaired, until the operation ends and fresh monitoring arrives.</div>}

    {data.public ? <>
      <Section title="New" right={<span className="text-dim text-[12px]">{data.new.length}</span>}>{data.new.length ? <Groups groups={data.new} /> : <Empty>Nothing new.</Empty>}</Section>
      {!!data.knownOpen?.length && <Section title="Known or expected"><Groups groups={data.knownOpen} /></Section>}
    </> : <>
      {!!yours.length && <Section title="Needs you" right={<span className="text-dim text-[12px]">{yours.length}</span>}>
        <div className="space-y-2">{yours.map((i) => <Incident key={i.id} item={i} known={data.known} now={now} admin={admin} reload={reload} />)}</div></Section>}
      <Section title="New" right={<span className="text-dim text-[12px]">{waiting.length}</span>}>
        {waiting.length ? <div className="space-y-2">{waiting.map((i) => <Incident key={i.id} item={i} known={data.known} now={now} admin={admin} reload={reload} />)}</div>
          : <Empty>{data.stale ? 'No triage data has arrived yet.' : 'Nothing new.'}</Empty>}</Section>
      {!!active.length && <Section title="Looked at by the agent" right={<span className="text-dim text-[12px]">{active.length}</span>}>
        <div className="space-y-2">{active.map((i) => <Incident key={i.id} item={i} known={data.known} now={now} admin={admin} reload={reload} />)}</div></Section>}
      <Section title="Known" right={<span className="text-dim text-[12px]">{data.known.length} entr{data.known.length === 1 ? 'y' : 'ies'} · {c.known} open · {c.expected} expected</span>}>
        {data.known.length ? <div className="space-y-2">{data.known.map((k) => <Known key={k.id} entry={k} now={now} admin={admin} reload={reload} />)}</div>
          : <Empty>Nothing is filed as known. Open an incident and choose Known… to file it with a reason.</Empty>}</Section>
    </>}
    {!!data.held.length && <Section title="Held for an operation" right={<span className="text-dim text-[12px]">{c.held}</span>}><Groups groups={data.held} /></Section>}
    {!!data.muted?.length && <Section title="Muted by policy" right={<span className="text-dim text-[12px]">{mutedCount}</span>}><Groups groups={data.muted} /></Section>}
    {!!data.review.length && <Section title="Review only" right={<span className="text-dim text-[12px]">{c.review}</span>}><Groups groups={data.review} /></Section>}
    {!!data.ended.length && <Section title="Ended this week" right={<span className="text-dim text-[12px]">{data.ended.length} newest</span>}>
      <div className="panel divide-y divide-line">{data.ended.map((e) => <div key={e.id} className="px-3 py-2 text-[12px] flex flex-wrap items-start gap-3">
        <span className={`tag shrink-0 ${e.outcome === 'filed' || e.outcome === 'muted' ? 'text-dim' : 'lv-ok'}`}>{e.outcome === 'filed' ? 'Filed as known' : e.outcome === 'muted' ? 'Muted' : e.ledger?.state === 'fixed' ? 'Fixed' : 'Recovered'}</span>
        <span className="min-w-0 flex-1 break-words"><Severity level={e.severity} />{e.title} <span className="text-dim">· {e.kind}</span>{e.ledger?.summary && <span className="text-dim"> · {e.ledger.summary}</span>}</span>
        <span className="text-dim text-[11px]" title={clock(e.endedAt)}>{ago(e.endedAt, now)} ago</span>
      </div>)}</div></Section>}
    <p className="text-dim text-[11px] mt-4">
      An incident is everything new on one network, CI host, repository queue, failing job, AWS resource or website. It opens once, however many faults join it, and closes when monitoring has seen none of them for an hour.
      Fixed means the agent changed something; only monitoring says it worked. A known entry lapses when nothing has matched it for a day, unless it is kept.
    </p>
  </div>;
}
