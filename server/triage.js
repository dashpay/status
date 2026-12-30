// Triage: what monitoring reports, sorted by whether anybody needs to hear
// about it. Monitoring (server/incidents.js) keeps one issue per failing check
// and says nothing about how they relate. This module puts them in piles:
//
//   known     somebody filed it with a reason: it is being lived with
//   expected  it follows from something known (a known entry `covers` it)
//   held      a recognised operation is in progress on its network or host
//   review    informational; nothing to repair
//   new       none of the above
//
// and groups what is new into incidents: one per network, CI host, repository
// queue, failing job, AWS resource, family of sibling alarms or website, so that
// thirty jobs waiting for the same runners are one thing to look at, and so is
// the disk alarm of five hosts of one kind. A new incident wakes the triage worker
// through a wake hook (server/hooks.js); the worker looks, repairs what it may,
// and reports back here what it did. Monitoring alone decides when a fault is
// over: nothing in this file ends an issue.
//
// The web process is the only writer of both files. The incident sidecar is
// not involved: it produces issues, and this reads them.
import { createHash, timingSafeEqual } from 'node:crypto';
import { statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { TITLES, wildcard } from './incidents.js';
import { describe } from './remediation.js';
import { defaultPolicy, nodeRows, resolveIssuePolicy } from './remediation-control.js';

const RANK = { info: 0, warning: 1, critical: 2 };
const rank = (severity) => RANK[severity] ?? 1;
const worst = (severities) => severities.reduce((a, b) => (rank(b) > rank(a) ? b : a), 'info');
const DOMAINS = ['network', 'ci', 'aws', 'maintenance', 'website'];
// After the last fault of an incident clears, the incident stays open this
// long: a fault that comes back within the hour is the same incident, with the
// same Slack thread, not a new one.
export const QUIET_MS = 60 * 60_000;
// How long a muted incident waits for the agent thread the worker said is at
// work on it. The worker hands a thread that has not ended after 45 minutes to
// a person (THREAD_LIMIT, triage_worker.py) and believes an end on the second
// of its looks, which are up to 15 minutes apart: 75 minutes at the outside,
// and a margin. After that nobody is going to report, and it ends as muted.
export const THREAD_WAIT_MS = 90 * 60_000;
// The different things an incident's faults ask the policy, kept for the time
// after its last fault has cleared. An incident with more is not kept track of.
// (Every alarm of a family asks for itself: the largest family is 53 hosts.)
const MAX_ASKED = 100;
// A known entry that has matched nothing for a day is dropped, so that the
// same fault next month is new again. A standing entry is kept.
export const LAPSE_MS = 24 * 3600_000;
export const ENDED_KEEP_MS = 7 * 24 * 3600_000;
export const ENDED_MAX = 200;
export const MAX_ENTRIES = 300;
export const MAX_PATTERNS = 200;
// Across the whole known list. Every open issue is tried against every pattern.
export const MAX_TOTAL_PATTERNS = 3000;
// Incidents open at once. A fault that would open one more waits, and is counted.
export const MAX_OPEN = 500;
const FRESH_MS = 180_000;
// The answer for a visitor without an account is kept this long.
const PUBLIC_MS = 5000;
// How long a fault has to last before it counts (TRIAGE_SETTLE_SECONDS). Three
// looks of monitoring: one failed sample of a probe is not an incident.
export const SETTLE_SECONDS = 180;
// A host whose only fault is its Tor sidecar's check through an exit relay
// (`tor_exit`, shared/evaluate.js) waits this long instead. That check failed
// for 4 to 12 minutes at a time, eighteen times in five weeks on four devnets,
// and passed again with nothing done, Core at the tip throughout. A Tor that is
// broken for another reason is seen 12 minutes later for it. With any other fault beside it, or with
// Tor left behind by a restarted Core (the fault `container`), the host counts
// after the ordinary wait. Never shorter than the ordinary wait, and no wait
// where that is none.
export const TOR_EXIT_SETTLE_SECONDS = 900;
const TOR_EXIT = JSON.stringify(['tor_exit', '']);
export function settleOf(issue, settleMs) {
  const faults = issue?.code === 'host_health' && Array.isArray(issue.evidence?.faults) ? issue.evidence.faults : [];
  return settleMs > 0 && faults.length > 0 && faults.every((f) => f === TOR_EXIT) ? Math.max(settleMs, TOR_EXIT_SETTLE_SECONDS * 1000) : settleMs;
}
// What the worker may say about an incident.
//   working    a repair run has started
//   fixed      the worker changed something and believes the fault is repaired
//   needs_you  it cannot or may not repair it; a person was told
//   noted      looked at, nothing to do (it recovered by itself, a duplicate)
export const STATES = ['working', 'fixed', 'needs_you', 'noted'];

const iso = (ms) => new Date(ms).toISOString();
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const field = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 256 && ![...v].some((ch) => ch.charCodeAt(0) < 32);
const stars = (v) => /^\**$/.test(v.trim());

// A pattern names issues by the four fields monitoring identifies them with,
// each matched whole with `*` for any run of characters, and optionally by the
// name of the CI job. `severity` is a ceiling: the same fault grown worse than
// it was when somebody filed it is news again.
export function validPattern(p) {
  if (!object(p)) throw new Error('a pattern is an object');
  const unknown = Object.keys(p).find((k) => !['domain', 'scope', 'target', 'code', 'name', 'severity'].includes(k));
  if (unknown) throw new Error(`a pattern has no field ${JSON.stringify(unknown).slice(0, 40)}`);
  if (!DOMAINS.includes(p.domain)) throw new Error(`a pattern's domain is one of ${DOMAINS.join(', ')}`);
  for (const k of ['scope', 'target', 'code']) if (!field(p[k])) throw new Error(`a pattern needs ${k}: text, or * for any`);
  if (p.name !== undefined && !field(p.name)) throw new Error('a pattern\'s name is text when given');
  if (!Object.hasOwn(RANK, p.severity)) throw new Error('a pattern\'s severity is info, warning or critical');
  // A whole domain cannot be filed away in one line: a pattern names a scope
  // or a target, at least in part, or one code written out. A name of `*` is
  // no name.
  if (stars(p.scope) && stars(p.target) && p.code.includes('*')) throw new Error('a pattern must name a scope or a target, or one code without *');
  const name = p.name === undefined || stars(p.name) ? undefined : p.name.trim();
  return { domain: p.domain, scope: p.scope.trim(), target: p.target.trim(), code: p.code.trim(), ...(name === undefined ? {} : { name }), severity: p.severity };
}

export function matches(pattern, issue) {
  if (pattern.domain !== issue.domain) return false;
  if (!wildcard(pattern.scope, str(issue.scope)) || !wildcard(pattern.target, str(issue.target)) || !wildcard(pattern.code, str(issue.code))) return false;
  return pattern.name === undefined || wildcard(pattern.name, str(issue.evidence?.jobName ?? issue.evidence?.name));
}

// Alarms that are one check on several resources are told by their names: the
// same but for a number that stands alone in it
// (`testnet-hp-masternode-13-diskspace-monitoring` and `…-19-…`). The family's
// name has `*` where the number was. An alarm with no such number has no family
// (null) and stands alone; so does one with `*` in its name, which a pattern
// would read as "anything". The digits of an id
// (`…-AlarmLow-7db23782-e980-4761-aabf-…`) are not such a number: a UUID in a
// name is left as it is. Names alone decide: two alarms named alike but for a
// number are taken for the same check (`http-404-errors`, `http-500-errors`).
// (The last lookahead: digits glued to the front of a UUID are not a number either.)
const NUMBERED = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(?<![A-Za-z0-9])\d+(?![A-Za-z0-9])(?!-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
export function alarmFamily(name) {
  if (typeof name !== 'string' || name.includes('*')) return null;
  const family = name.replace(NUMBERED, (found, id) => id ?? '*');
  return family === name ? null : family;
}
// The family as a pattern, for "and whatever else it causes". In a pattern `*`
// stands for any text, not only for a number, so the pattern also names an
// alarm with more words where the number is
// (`testnet-hp-masternode-13-root-diskspace-monitoring`), and where the number
// is all that tells one kind of host from another (`testnet-1-disk`) it names
// the other kinds as well. That much is left to whoever ticks the box. A number
// at the start or the end of the name would make it every alarm of those hosts
// (`testnet-seed-*`): such a family has no pattern (null), and is filed alarm
// by alarm or with patterns written out.
const familyPattern = (family) => (/^[^A-Za-z0-9]*\*|\*[^A-Za-z0-9]*$/.test(family) ? null : family);

// Which incident an issue belongs to, and how it is filed when somebody says
// "known". `exact` names this fault only. `wide` names everything of the kind
// the incident is about, for "and whatever else this causes". A job that fails
// or waits is a new issue every time, so for those the kind is the only handle
// there is and `exact` is the wide pattern.
export function groupOf(issue) {
  const e = object(issue.evidence) ? issue.evidence : {};
  const scope = str(issue.scope), target = str(issue.target), code = str(issue.code), severity = Object.hasOwn(RANK, issue.severity) ? issue.severity : 'warning';
  const exact = { domain: issue.domain, scope, target, code, severity };
  const repo = str(e.repo) || target.split('/').slice(0, 2).join('/');
  if (issue.domain === 'network') return { key: ['network', scope], title: scope, kind: 'Network', exact, wide: { domain: 'network', scope, target: '*', code: '*', severity } };
  if (issue.domain === 'ci' && code === 'queue_wait') {
    const kind = { domain: 'ci', scope, target: `${repo}/*`, code, severity };
    return { key: ['ci', 'queue', repo], title: `${repo} · jobs waiting for a runner`, kind: 'CI queue', exact: kind, wide: null };
  }
  if (issue.domain === 'ci' && code === 'job_failed') {
    const name = str(e.jobName);
    const kind = { domain: 'ci', scope: '*', target: `${repo}/*`, code, ...(name ? { name } : {}), severity };
    return { key: ['ci', 'job', repo, name], title: `${repo} · ${name || 'job'} failing`, kind: 'CI job', exact: kind, wide: null };
  }
  if (issue.domain === 'ci' && code === 'queue_stale') return { key: ['ci', 'queue-monitor'], title: 'CI queue observation', kind: 'CI', exact, wide: null };
  if (issue.domain === 'ci') return { key: ['ci', 'host', scope], title: scope, kind: 'CI host', exact, wide: { domain: 'ci', scope, target: '*', code: '*', severity } };
  if (issue.domain === 'aws' && ['idle_volume', 'idle_address'].includes(code)) return { key: ['aws', 'idle'], title: 'Unused AWS resources', kind: 'AWS', exact, wide: { domain: 'aws', scope: '*', target: '*', code, severity } };
  if (issue.domain === 'aws' && ['aws_stale', 'aws_collection_failed', 'aws_health_missing'].includes(code)) return { key: ['aws', 'monitor'], title: 'AWS collection', kind: 'AWS', exact, wide: null };
  // The same alarm on each of several resources (the disk alarm of every
  // evonode) is one incident: what trips one is as a rule close on the
  // others, and whoever looks should look at all of them. `wide` is the family.
  // `separate`: the policy is set for each alarm, so what is said of one of
  // them is not said of the incident (advance).
  const family = issue.domain === 'aws' && code === 'aws_alarm' ? alarmFamily(target) : null;
  if (family) return { key: ['aws', 'alarms', scope, family], title: `${family.replaceAll('*', '#')} (${scope})`, kind: 'AWS', exact, separate: true,
    wide: familyPattern(family) ? { domain: 'aws', scope, target: familyPattern(family), code, severity } : null };
  // Data transfer out: one incident per network and region. Nothing follows
  // from it that could be filed along with it, so it cannot be widened.
  if (issue.domain === 'aws' && code === 'aws_egress') return { key: ['aws', 'egress', scope, target], title: `Data transfer out: ${target.replace(/^egress:/, '')} (${scope})`, kind: 'AWS', exact, wide: null };
  if (issue.domain === 'aws') return { key: ['aws', scope, target], title: `${target} (${scope})`, kind: 'AWS', exact, wide: null };
  if (issue.domain === 'maintenance') return { key: ['maintenance', code, target], title: `${TITLES[code] || 'Release task'}${str(e.tag) ? ` · ${str(e.tag).slice(0, 100)}` : ''}`, kind: 'Release task', exact, wide: null };
  // One incident for a website, whichever of its pages are wrong: a site that
  // is down fails every page at once.
  if (issue.domain === 'website' && code === 'website_stale') return { key: ['website', 'monitor'], title: 'Website page checks', kind: 'Website', exact, wide: null };
  if (issue.domain === 'website') return { key: ['website', scope], title: scope, kind: 'Website', exact, wide: { domain: 'website', scope, target: '*', code: '*', severity } };
  return { key: [str(issue.domain), scope, target], title: target || scope, kind: 'Other', exact, wide: null };
}

// One issue, one pile. A known entry is asked first, then what it covers; an
// issue above the ceiling of every pattern that names it is new, and says which
// entry it has outgrown. A target muted by remediation policy stays out of new
// incidents (pile `muted`) while remaining visible on the page.
export function pileOf(issue, entries, policy = null, mode = policy ? resolveIssuePolicy(policy.control, issue, policy) : null) {
  let outgrown = null;
  for (const [list, pile] of [['match', 'known'], ['covers', 'expected']]) {
    for (const entry of entries) for (const pattern of entry[list]) {
      if (!matches(pattern, issue)) continue;
      if (rank(issue.severity) <= rank(pattern.severity)) return { pile, entry: entry.id };
      outgrown ??= entry.id;
    }
  }
  // Held, and named by an entry it reads worse than: said here too.
  if (issue.suppressed) return { pile: 'held', ...(outgrown ? { outgrown } : {}) };
  if (issue.severity === 'info' && issue.domain !== 'maintenance') return { pile: 'review' };
  if (mode?.effective === 'mute') return { pile: 'muted', ...(outgrown ? { outgrown } : {}) };
  return { pile: 'new', ...(outgrown ? { outgrown } : {}) };
}

// Open issues with their pile. A host latte excluded from remediation is in no
// pile: it is on the CI page, and nothing here acts on it. `mode`: what the
// policy says about the issue, when there is a policy to ask.
export function sort(issues, entries, policy = null) {
  return (Array.isArray(issues) ? issues : []).filter((i) => object(i) && i.status !== 'resolved' && !i.remediationExcluded && typeof i.id === 'string' && DOMAINS.includes(i.domain))
    .map((issue) => {
      const mode = policy ? resolveIssuePolicy(policy.control, issue, policy) : null;
      return { issue, ...pileOf(issue, entries, policy, mode), ...(mode ? { mode } : {}) };
    });
}

// Incidents over time. `previous` is what was saved; the result is what to
// save. An incident opens when its group has a new issue and none is open, and
// ends when the group has had none for QUIET_MS (recovered) or as soon as its
// issues were filed as known (filed). Its severity is the worst it has had; it
// is revised, and the worker woken again, only when it gets worse than that.
//
// `settleMs`: a fault counts only once it has been there that long without a
// break, and a higher severity only once it has held that long. A probe that
// fails for one sample, or a host that reads critical for one, opens nothing,
// revises nothing and wakes nobody. `pending` in the result is how long each
// new issue has been seen, kept between looks. `levels` of an incident is the
// severity each of its faults had when it last counted: what a fault is filed
// at when it is held, whatever it reads while the change runs.
export function advance(previous, sorted, now, settleMs = 0) {
  const at = iso(now);
  const open = new Map((previous?.episodes || []).map((e) => [e.key, structuredClone(e)]));
  let ended = [...(previous?.ended || [])];
  // An issue that is already part of an open incident has done its waiting.
  const since = new Map();
  for (const e of open.values()) for (const id of e.issues) since.set(id, iso(0));
  // A muted fault keeps its clock and opens nothing: it counts at once when it
  // is unmuted, and for a visitor without an account it settles as any other.
  // `mutedKeys`: the incidents (by key) that have such a fault now. `mutedIds`:
  // such faults of a family of alarms, each of which is muted by itself: a
  // muted sibling says nothing of an incident it was never part of. The same
  // for the fault of a node that is muted by its own row while its network is
  // not (`mode.node`): the rest of the network's incident goes on without it.
  const pending = {}, groups = new Map(), mutedKeys = new Set(), mutedIds = new Set();
  for (const s of sorted) {
    if (s.pile !== 'new' && s.pile !== 'muted') continue;
    const id = s.issue.id, severity = Object.hasOwn(RANK, s.issue.severity) ? s.issue.severity : 'warning';
    const p = previous?.pending?.[id] ? { ...previous.pending[id] } : { since: since.get(id) || at, level: severity };
    if (rank(severity) > rank(p.level)) {
      if (p.up?.level !== severity) p.up = { level: severity, since: at };
      if (now - Date.parse(p.up.since) >= settleMs) { p.level = severity; delete p.up; }
    } else { p.level = severity; delete p.up; }
    pending[id] = p;
    if (now - Date.parse(p.since) < settleOf(s.issue, settleMs)) continue;
    const group = groupOf(s.issue), key = JSON.stringify(group.key);
    if (s.pile === 'muted') { if (group.separate || s.mode?.node) mutedIds.add(id); else mutedKeys.add(key); continue; }
    if (!groups.has(key)) groups.set(key, { group, items: [], modes: [] });
    // The severity that has held, not the one of this moment.
    groups.get(key).items.push({ ...s.issue, severity: p.level });
    if (s.mode) groups.get(key).modes.push(s.mode);
  }
  const pile = new Map(sorted.map((s) => [s.issue.id, s.pile]));
  const outgrown = new Set(sorted.filter((s) => s.outgrown).map((s) => s.issue.id));
  const reading = new Map(sorted.map((s) => [s.issue.id, s.issue.severity]));
  // What of an incident a change in progress holds, as far as it is what the
  // incident has now: the faults that were current on its last look, any other
  // of its faults that no entry names, and one that reads no worse than it
  // last counted (it had outgrown its entry before the hold). A fault that was
  // filed long ago and reads above its ceiling only while its host restarts is
  // not among them.
  const heldOf = (e, was) => e.issues.filter((id) => pile.get(id) === 'held'
    && (was.has(id) || !outgrown.has(id) || rank(reading.get(id)) <= rank(e.levels?.[id] ?? e.severity)));
  let unopened = 0;
  for (const [key, { group, items, modes }] of groups) {
    const severity = worst(items.map((i) => i.severity)), things = [...new Set(items.map(thingOf))], ids = items.map((i) => i.id);
    let e = open.get(key);
    if (!e) {
      if (open.size >= MAX_OPEN) { unopened += 1; continue; }
      e = { id: hash(key, at).slice(0, 16), key, title: group.title, kind: group.kind, openedAt: at, severity, revision: 1, issues: [], things: [], current: [], clearSince: null, ledger: null };
      open.set(key, e);
    } else {
      const had = new Set(e.things);
      if (rank(severity) > rank(e.severity)) { e.severity = severity; e.revision += 1; }
      // A different thing failing in the same place is news too. The same thing
      // again is not: a job that waits or fails is one thing however often.
      else if (things.some((t) => !had.has(t))) e.revision += 1;
      e.clearSince = null;
    }
    // What is open now goes last, so that the cut never drops it.
    const now_ = new Set(ids), was = new Set(e.current || []);
    e.issues = [...e.issues.filter((id) => !now_.has(id)), ...ids].slice(-500);
    e.things = [...new Set([...e.things, ...things])].slice(-500);
    e.current = [...heldOf(e, was), ...ids].slice(-500);
    const levels = { ...e.levels }, kept = new Set(e.issues);
    for (const i of items) levels[i.id] = i.severity;
    e.levels = Object.fromEntries(Object.entries(levels).filter(([id]) => kept.has(id)));
    // What its faults ask the policy, one of each kind: kept for the time
    // after, when its last fault has cleared and the worker closes it. The
    // answer is looked up again then, so a setting changed in between counts.
    if (modes.length === items.length) {
      const asked = [...new Map(items.map((i, n) => [`${modes[n].key}\n${modes[n].source}`, askedOf(i)])).values()];
      if (asked.length <= MAX_ASKED) e.asked = asked; else delete e.asked;
    }
  }
  for (const [key, e] of open) {
    if (groups.has(key)) continue;
    // Held for an operation is neither over nor new: while the incident has
    // such a fault it waits as it is, and no quiet hour runs, whatever was clear
    // before the hold. Filing what it has now during the hold ends it as filed
    // and not, an hour later, as a recovery.
    const held = heldOf(e, new Set(e.current || []));
    if (held.length) { e.current = held; e.clearSince = null; continue; }
    // Filed: what was new on the last look is known now. A fault that recovered
    // beside one is a recovery, and gets its quiet hour.
    const filed = (e.current || []).some((id) => pile.get(id) === 'known' || pile.get(id) === 'expected');
    // Muted: a fault of this incident is there and its target is muted, whether
    // it was open on the last look or came back during the quiet hour. An
    // incident is not called recovered while a fault of it is there.
    const muted = !filed && (mutedKeys.has(key) || e.issues.some((id) => mutedIds.has(id)));
    // While the worker says an agent is at work on it, it is not ended under
    // that thread: it waits as a held one does, and ends as muted when the
    // worker has reported what came of it, or when the thread is older than
    // the worker lets one become (a worker that lost track never reports).
    if (muted && e.ledger?.state === 'working' && now - Date.parse(e.ledger.at) < THREAD_WAIT_MS) { e.clearSince = null; continue; }
    e.current = [];
    if (!filed && !muted) {
      e.clearSince ??= at;
      if (now - Date.parse(e.clearSince) < QUIET_MS) continue;
    }
    open.delete(key);
    const over = { ...e, endedAt: filed || muted ? at : e.clearSince, outcome: filed ? 'filed' : muted ? 'muted' : 'recovered' };
    delete over.levels;
    delete over.asked;
    ended.push(over);
  }
  ended = ended.filter((e) => now - Date.parse(e.endedAt) <= ENDED_KEEP_MS).slice(-ENDED_MAX);
  return { episodes: [...open.values()], ended, unopened, pending };
}

// What an incident consists of, for telling "more of the same" from "something
// else": the pattern an issue would be filed under, without its severity.
const thingOf = (issue) => JSON.stringify({ ...groupOf(issue).exact, severity: undefined });

// The network an incident is the incident of, or null for any other kind.
const networkOf = (episode) => {
  try { const key = JSON.parse(episode.key); return Array.isArray(key) && key.length === 2 && key[0] === 'network' && typeof key[1] === 'string' ? key[1] : null; } catch { return null; }
};

// What the worker has not been shown: an incident it has not reported on, or
// one that has got worse or gained a different fault since the revision it
// reported at.
export const unattended = (episodes) => episodes.filter((e) => !e.ledger || e.ledger.revision < e.revision).map((e) => `${e.id}:${e.revision}`);

// Known entries past their date, or idle for a day, are dropped. `idleSince` is
// when an entry was first seen to match no open issue at all.
export function lapse(entries, issues, now) {
  const open = (Array.isArray(issues) ? issues : []).filter((i) => object(i) && i.status !== 'resolved');
  const kept = [], dropped = [];
  for (const entry of entries) {
    const matched = open.some((i) => [...entry.match, ...entry.covers].some((p) => matches(p, i)));
    const next = { ...entry, idleSince: matched ? null : entry.idleSince || iso(now) };
    const over = entry.until && Date.parse(entry.until) <= now ? 'date' : !matched && !entry.standing && now - Date.parse(next.idleSince) >= LAPSE_MS ? 'idle' : null;
    if (over) dropped.push({ id: entry.id, why: over }); else kept.push(next);
  }
  return { kept, dropped };
}

const patterns = (list, least) => {
  if (!Array.isArray(list) || list.length < least || list.length > MAX_PATTERNS) throw new Error(`between ${least} and ${MAX_PATTERNS} patterns are needed`);
  const seen = new Set();
  return list.map(validPattern).filter((p) => { const k = JSON.stringify(p); return !seen.has(k) && seen.add(k); });
};
const reasonOf = (v) => {
  if (typeof v !== 'string' || v.trim().length < 3 || v.length > 500) throw new Error('a reason of 3 to 500 characters is needed: why this is known');
  return v.trim();
};
function validEntry(e) {
  try {
    if (!object(e) || !/^[a-f0-9]{12}$/.test(e.id)) return null;
    return { id: e.id, title: str(e.title).slice(0, 300), reason: reasonOf(e.reason), match: patterns(e.match, 1), covers: patterns(e.covers || [], 0),
      standing: e.standing === true, until: time(e.until), by: str(e.by).slice(0, 39), worker: e.worker === true, at: time(e.at), idleSince: time(e.idleSince),
      ...(time(e.changedAt) ? { changedBy: str(e.changedBy).slice(0, 39), changedAt: time(e.changedAt) } : {}) };
  } catch { return null; }
}
const validLedger = (l) => (object(l) && STATES.includes(l.state) && Number.isSafeInteger(l.revision)
  ? { state: l.state, revision: l.revision, summary: str(l.summary).slice(0, 2000), slack: object(l.slack) ? { channel: str(l.slack.channel), ts: str(l.slack.ts) } : null,
    thread: str(l.thread).slice(0, 100) || null, by: str(l.by).slice(0, 39), at: time(l.at), since: time(l.since) } : null);
const strings = (list) => (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string').slice(-500);
// How long each new issue has been seen: { <issue id>: { since, level, up? } }.
function validPending(value) {
  const out = {};
  for (const [id, p] of Object.entries(object(value) ? value : {}).slice(0, 20_000)) {
    if (!object(p) || !time(p.since) || !Object.hasOwn(RANK, p.level)) continue;
    out[id] = { since: time(p.since), level: p.level, ...(object(p.up) && Object.hasOwn(RANK, p.up.level) && time(p.up.since) ? { up: { level: p.up.level, since: time(p.up.since) } } : {}) };
  }
  return out;
}
const validEpisode = (e) => (object(e) && /^[a-f0-9]{16}$/.test(e.id) && typeof e.key === 'string' && time(e.openedAt) && Number.isSafeInteger(e.revision)
  ? { id: e.id, key: e.key, title: str(e.title).slice(0, 300), kind: str(e.kind).slice(0, 40), openedAt: time(e.openedAt), severity: Object.hasOwn(RANK, e.severity) ? e.severity : 'warning', revision: e.revision,
    issues: strings(e.issues), things: strings(e.things), current: strings(e.current), clearSince: time(e.clearSince), ledger: validLedger(e.ledger),
    ...(time(e.endedAt) ? { endedAt: time(e.endedAt), outcome: ['filed', 'muted'].includes(e.outcome) ? e.outcome : 'recovered' } : { ...validLevels(e.levels), ...validAsked(e.asked) }) } : null);
// As much of a fault as the policy goes by (server/remediation-control.js).
const askedOf = (i) => ({ domain: str(i.domain).slice(0, 40), scope: str(i.scope).slice(0, 512), target: str(i.target).slice(0, 512), code: str(i.code).slice(0, 80),
  ...(typeof i.evidence?.repo === 'string' ? { evidence: { repo: i.evidence.repo.slice(0, 210) } } : {}) });
// What an open incident's faults ask the policy (advance).
function validAsked(list) {
  const asked = (Array.isArray(list) ? list : []).filter(object).slice(0, MAX_ASKED).map(askedOf);
  return asked.length ? { asked } : {};
}
// The severity each fault of an open incident had when it last counted.
function validLevels(value) {
  const levels = Object.entries(object(value) ? value : {}).filter(([, level]) => Object.hasOwn(RANK, level)).slice(-500);
  return levels.length ? { levels: Object.fromEntries(levels) } : {};
}
// A held fault as it last counted: often it reads worse while the change runs,
// and nobody has looked at that reading. An incident from before that record
// was kept gives the worst it has counted.
const asCounted = (episode, issue) => {
  const level = episode.levels?.[issue.id] ?? episode.severity;
  return rank(issue.severity) > rank(level) ? { ...issue, severity: level } : issue;
};
// Whether an entry names a held fault at the level it counted at already: then
// it is filed as far as anybody has looked, and filing it again adds nothing.
const filedAsCounted = (episode, issue, entries) => ['known', 'expected'].includes(pileOf({ ...asCounted(episode, issue), suppressed: false }, entries).pile);

// Listed for the page and the worker. Evidence names hosts, branches and
// resources, and a reason is somebody's note: both are for administrators and
// the worker. Everyone else gets counts by network or area, as on the other
// pages.
const AREA = { ci: 'CI', aws: 'AWS', maintenance: 'Release tasks', website: 'Websites' };
function listing(items, full) {
  const groups = new Map();
  for (const { issue } of items) {
    const g = full ? groupOf(issue) : { key: issue.domain === 'network' ? ['network', issue.scope] : [issue.domain], title: issue.domain === 'network' ? issue.scope : AREA[issue.domain], kind: issue.domain === 'network' ? 'Network' : 'Area' };
    const key = JSON.stringify(g.key);
    if (!groups.has(key)) groups.set(key, { key, title: g.title, kind: g.kind, issues: [] });
    groups.get(key).issues.push(project(issue, full));
  }
  return [...groups.values()].map((g) => ({ ...g, severity: worst(g.issues.map((i) => i.severity)), firstSeen: g.issues.map((i) => i.firstSeen).filter(Boolean).sort()[0] || null,
    ...(full ? {} : { issues: undefined, count: g.issues.length }) }));
}
function project(issue, full) {
  const base = { id: issue.id, domain: issue.domain, code: issue.code, severity: issue.severity, title: TITLES[issue.code] || 'Status issue', firstSeen: time(issue.firstSeen), lastSeen: time(issue.lastSeen) };
  if (!full) return base;
  return { ...base, scope: str(issue.scope).slice(0, 512), target: str(issue.target).slice(0, 512), detail: null, link: null, ...describe(issue), group: undefined,
    evidence: object(issue.evidence) ? issue.evidence : {} };
}

// The store. `hooks` is the wake-hook module of the same process; `hook` is
// the name of a hook with source "console" that the worker's listener waits
// on. Without one configured nothing is woken and the worker's own timer finds
// the incident a little later. `nodes` gives the names of a network's nodes as
// the console has them, or null when it cannot say: what the row of a single
// node is held against (`unknown` in view).
export function createTriage({ dataDir, clock = Date.now, hooks = null, hook = process.env.TRIAGE_HOOK || 'remediation', workersFile = process.env.TRIAGE_WORKERS_FILE,
  control = () => ({ dispatch: 'off', policy: defaultPolicy() }), devnets = () => [], mainnets = () => [], nodes = () => null,
  settleMs = Number(process.env.TRIAGE_SETTLE_SECONDS ?? SETTLE_SECONDS) * 1000, log = (entry) => console.info(JSON.stringify(entry)), onChange = () => {} } = {}) {
  if (!Number.isFinite(settleMs) || settleMs < 0 || settleMs > 3600_000) settleMs = SETTLE_SECONDS * 1000;
  const knownPath = join(dataDir, 'remediation-known.json'), triagePath = join(dataDir, 'remediation-triage.json');
  const loadKnown = () => (readJSON(knownPath)?.entries || []).map(validEntry).filter(Boolean).slice(0, MAX_ENTRIES);
  const saveKnown = (entries) => writeAtomic(knownPath, JSON.stringify({ schemaVersion: 1, entries }));
  const loadTriage = () => {
    const t = readJSON(triagePath);
    return { episodes: (t?.episodes || []).map(validEpisode).filter(Boolean), ended: (t?.ended || []).map(validEpisode).filter((e) => e?.endedAt),
      // As long as the list of open incidents can be (MAX_OPEN), so that none is forgotten and woken for twice.
      unopened: Number.isSafeInteger(t?.unopened) && t.unopened > 0 ? t.unopened : 0, pending: validPending(t?.pending), woken: (Array.isArray(t?.woken) ? t.woken : []).filter((x) => typeof x === 'string').slice(0, MAX_OPEN) };
  };
  const saveTriage = (t) => writeAtomic(triagePath, JSON.stringify({ schemaVersion: 1, ...t }));
  const incidentState = () => readJSON(join(dataDir, 'incidents', 'state.json'));
  const fresh = (state, now) => Number.isFinite(Date.parse(state?.generatedAt)) && now - Date.parse(state.generatedAt) <= FRESH_MS && Date.parse(state.generatedAt) <= now + 60_000;
  const readControl = (override) => {
    const c = typeof override === 'function' ? override() : override;
    if (c && typeof c === 'object') return c;
    return typeof control === 'function' ? control() : control;
  };
  const policyCtx = (ctrl) => ({ control: ctrl || readControl(), devnets: typeof devnets === 'function' ? devnets() : devnets, mainnets: typeof mainnets === 'function' ? mainnets() : mainnets });
  let workerSeenAt = null;

  // Bring both files up to what monitoring says now, and wake the worker for
  // whatever it has not been shown. Nothing moves on stale monitoring: an
  // incident must not be called recovered because the monitor stopped.
  // The last look is kept, for the answer to a visitor without an account: such
  // a request sorts nothing and writes nothing. The file watch and the timer in
  // the web process keep it current.
  let snapshot = null;
  const memo = new Map(), ended = new Set();
  const changed = () => { memo.clear(); onChange(); };
  const keep = (state, entries, triage, ctx) => {
    memo.clear();
    snapshot = { generatedAt: time(state?.generatedAt), entries, triage, sorted: sort(state?.issues, entries, ctx) };
    return snapshot;
  };
  function refresh() {
    const now = clock(), state = incidentState(), ctx = policyCtx();
    // The row of a node that has reached its end time is not in force any
    // more (server/remediation-control.js). On record once, when a look first finds it so.
    const expired = Array.isArray(ctx.control?.expired) ? ctx.control.expired : [];
    for (const key of ended) if (!expired.includes(key)) ended.delete(key);
    for (const key of expired) if (!ended.has(key)) { ended.add(key); log({ event: 'remediation-row-ended', key: str(key).slice(0, 220), at: iso(now) }); }
    let entries = loadKnown();
    const before = loadTriage();
    if (!fresh(state, now)) return keep(state, entries, before, ctx);
    // A file that cannot be written must not wake the worker on every look: what
    // was woken for is in that file.
    let saved = true;
    const save = (what, fn) => { try { fn(); } catch (e) { saved = false; log({ event: 'triage-not-saved', what, error: String(e.message).slice(0, 200), at: iso(now) }); } };
    const lapsed = lapse(entries, state.issues, now);
    if (JSON.stringify(lapsed.kept) !== JSON.stringify(entries)) {
      entries = lapsed.kept;
      save('known', () => saveKnown(entries));
      for (const d of lapsed.dropped) log({ event: 'triage-known-lapsed', entry: d.id, why: d.why, at: iso(now) });
    }
    const next = advance(before, sort(state.issues, entries, ctx), now, settleMs);
    const want = unattended(next.episodes), had = new Set(before.woken);
    const news = want.filter((w) => !had.has(w));
    // Kept: what is still unattended, so a restart does not wake for it twice.
    const triage = { ...next, woken: want };
    if (JSON.stringify(triage) !== JSON.stringify(before)) { save('triage', () => saveTriage(triage)); changed(); }
    if (news.length && saved) {
      const fired = hooks?.fire?.(hook, 'triage') || null;
      log({ event: 'triage-wake', hook, incidents: news.length, seq: fired?.seq ?? null, at: iso(now) });
    }
    return keep(state, entries, triage, ctx);
  }

  // The answer to "what is going on": incidents by what is happening to them,
  // then the piles. `full` is an administrator or the worker, and looks afresh.
  // Everyone else gets the last look, and the same answer for a few seconds.
  // `dispatch` (or `control`) is asked only when an answer is made.
  // `maintenance` gives the networks a console operation is running on (or has
  // just finished on): their faults are held, and the page and the worker are
  // told why.
  function view({ full = false, visibleNetworks = [], dispatch, control: controlArg, catalog = null, maintenance = () => ({}) } = {}) {
    const now = clock(), key = full ? null : [...visibleNetworks].sort().join('\n'), hit = full ? null : memo.get(key);
    if (hit && now - hit.at < PUBLIC_MS && now >= hit.at) return hit.value;
    const { generatedAt, entries, triage, sorted } = full || !snapshot ? refresh() : snapshot;
    const stale = !(generatedAt && now - Date.parse(generatedAt) <= FRESH_MS && Date.parse(generatedAt) <= now + 60_000);
    const baseControl = readControl(controlArg);
    const dispatchState = dispatch !== undefined ? (typeof dispatch === 'function' ? dispatch() : dispatch) : baseControl.dispatch;
    const activeControl = { ...baseControl, dispatch: dispatchState === 'on' ? 'on' : 'off' };
    const ctx = policyCtx(activeControl);
    const state = { generatedAt }, master = activeControl.dispatch, operations = maintenance();
    const visible = new Set(visibleNetworks);
    const seen = sorted.filter((s) => full || s.issue.domain !== 'network' || visible.has(s.issue.scope));
    // New, and not there for long enough yet to count: listed nowhere, counted on their own.
    // (`settleMs > 0`: the look above stamps a fault a moment after `now` was read, and with no time to wait nothing waits.)
    const issueOf = new Map(sorted.map((s) => [s.issue.id, s.issue]));
    const waiting = new Set(Object.entries(triage.pending || {}).filter(([id, p]) => settleMs > 0 && now - Date.parse(p.since) < settleOf(issueOf.get(id), settleMs)).map(([id]) => id));
    // Without an account nothing of the policy shows: what is muted is counted
    // and listed as it would be with nothing muted.
    const pileSeen = (s) => (!full && s.pile === 'muted' ? 'new' : s.pile);
    const of = (pile) => seen.filter((s) => pileSeen(s) === pile && !(pile === 'new' && waiting.has(s.issue.id)));
    const settling = seen.filter((s) => pileSeen(s) === 'new' && waiting.has(s.issue.id)).length;
    const byId = new Map(sorted.map((s) => [s.issue.id, s]));
    const stateOf = (e) => (e.ledger && e.ledger.revision >= e.revision ? e.ledger.state : e.ledger ? 'worse' : 'new');
    // The row of a node that names no node (`known: false`): the console has
    // the nodes of that network (`nodes`), the name is not among them, and no
    // open fault is that node's. Such a row sets nothing apart, so it must not
    // hold its whole network back either; it is still listed, for the page to
    // say so. When the console cannot say what nodes the network has (no
    // state, or none in it) every row counts: a node that cannot be seen for
    // a moment is not one that is not there.
    const faulted = new Set(sorted.filter((s) => s.issue.domain === 'network' && s.issue.code === 'host_health').map((s) => `network:${str(s.issue.scope)}:node:${str(s.issue.target)}`));
    const lists = new Map();
    const namesOf = (network) => {
      if (!lists.has(network)) {
        let names = null;
        try { names = nodes(network); } catch { /* as if it could not say */ }
        lists.set(network, Array.isArray(names) && names.length ? names : null);
      }
      return lists.get(network);
    };
    const unknown = (row) => { const names = namesOf(row.network); return !!names && !names.includes(row.node) && !faulted.has(row.key); };
    const incident = (e) => {
      const mine = e.issues.map((id) => byId.get(id)).filter(Boolean);
      const current = mine.filter((s) => s.pile === 'new');
      // Faults of this incident that a change in progress holds: not news and
      // not over. They are listed apart, and can be filed like the open ones.
      // `filed` on a held fault: an entry names it at the level it counted at,
      // and it reads worse while it is held. It is not filed again.
      const held = mine.filter((s) => s.pile === 'held').map((s) => ({ ...s, filed: filedAsCounted(e, s.issue, entries) }));
      const first = current[0] || held.find((s) => !s.filed), group = first ? groupOf(first.issue) : null;
      const answers = new Map();
      const said = (issue) => answers.get(issue) || answers.set(issue, resolveIssuePolicy(activeControl, issue, ctx)).get(issue);
      // `apart`: the fault of a node whose own row is stricter than its
      // network's. It is looked at with the rest and is never repaired.
      const listed = (s) => ({ ...project(s.issue, true), ...(s.outgrown ? { outgrown: s.outgrown } : {}), ...(s.filed ? { filed: true } : {}), ...(said(s.issue).node ? { apart: true } : {}) });
      // What the policy says of it: by the faults it has now (open, else held,
      // else muted and waiting for its thread), every one of them. With none
      // left, by what its last faults asked (`asked`), answered by the policy
      // and the switch as they are now: the worker closes a repaired incident
      // after its fault has cleared.
      const activeFaults = current.length ? current : held.length ? held : mine.filter((s) => s.pile === 'muted');
      const resolutions = (activeFaults.length ? activeFaults.map((s) => s.issue) : e.asked || []).map(said);
      const repairable = (list) => (list.length > 0 && list.every((r) => r.fixing === 'on') ? 'on' : 'off');
      // A network with rows for single nodes (`network:<name>:node:<node>`):
      // those nodes are set apart, and so are their faults. `apart.fixing` is
      // what the policy says of the rest of the incident, for a worker that
      // leaves `apart.nodes` out of whatever it does there, sweeps of sibling
      // hosts included. `fixing` itself is for a worker that does not know of
      // such rows, and is "off" for as long as the network has one: told
      // "on", that worker would repair the network and the node with it.
      // A row that names no node (`unknown`, above) does none of this.
      const network = networkOf(e), rows = network ? nodeRows(activeControl.policy, network) : [], rest = resolutions.filter((r) => !r.node);
      // `faults`: how many of the faults listed with the incident are that node's.
      const theirs = new Map();
      for (const s of current) { const node = said(s.issue).node; if (node) theirs.set(node, (theirs.get(node) || 0) + 1); }
      const apart = rows.some((r) => !unknown(r)) ? { fixing: repairable(rest), nodes: rows.map((r) => ({ key: r.key, node: r.node, mode: r.mode, ...(r.until ? { until: r.until } : {}),
        faults: theirs.get(r.node) || 0, ...(unknown(r) ? { known: false } : {}) })) } : null;
      const incFixing = apart ? 'off' : repairable(resolutions);
      // Shown for the incident: what was said of the rest, when there is a rest.
      const shown = rest[0] || resolutions[0];
      const policy = shown ? { key: shown.key, configured: shown.configured, effective: shown.effective, source: shown.source } : null;
      return { id: e.id, title: e.title, kind: e.kind, severity: e.severity, revision: e.revision, openedAt: e.openedAt, clearSince: e.clearSince, endedAt: e.endedAt || null, outcome: e.outcome || null,
        state: e.endedAt ? 'ended' : stateOf(e), fixing: incFixing, policy, ...(apart ? { apart } : {}), ledger: e.ledger, issues: current.map(listed), held: held.map(listed), seen: e.issues.length, canWiden: !!group?.wide };
    };
    const incidents = full ? triage.episodes.map(incident).sort((a, b) => rank(b.severity) - rank(a.severity) || a.openedAt.localeCompare(b.openedAt)) : [];
    const known = full ? entries.map((entry) => ({ ...entry, issues: seen.filter((s) => s.entry === entry.id && s.pile === 'known').map((s) => project(s.issue, true)),
      expected: seen.filter((s) => s.entry === entry.id && s.pile === 'expected').map((s) => project(s.issue, true)) })) : [];
    const count = (name) => incidents.filter((i) => i.state === name).length;
    // `fixing` at the top is for a worker that knows no policy and goes by this
    // one value for every incident: "on" only when the master switch is on and
    // every incident of this answer may be repaired (with none, the switch
    // alone: there is nothing to act on). The worker of this release goes by
    // each incident's own `fixing`, and the page by `master`. Without an
    // account it is the switch, as it always was.
    const fixing = full ? (master === 'on' && incidents.every((i) => i.fixing === 'on') ? 'on' : 'off') : master;
    // `apart`: every node that has a row of its own, whichever network it is
    // of and whether or not it has a fault now. Whatever the worker repairs,
    // it changes nothing on these: a repair that goes over sibling hosts (the
    // disks of every evonode, say) leaves them out. This list is all the
    // console gives for an incident that is not the network's own: an alarm
    // or an instance check of that node is an AWS incident, with a `fixing`
    // of its own and no `apart`, because the policy does not know which node
    // an AWS resource is. There the worker alone keeps a repair off the node.
    const answer = { schemaVersion: 1, public: !full, at: iso(now), generatedAt: state.generatedAt, stale, fixing,
      ...(full ? { master, control: activeControl, apart: nodeRows(activeControl.policy).map((r) => (unknown(r) ? { ...r, known: false } : r)), ...(catalog ? { catalog: typeof catalog === 'function' ? catalog(sorted) : catalog } : {}) } : {}),
      worker: full ? { hook, seenAt: workerSeenAt === null ? null : iso(workerSeenAt) } : undefined,
      // Incidents that could not be opened because too many are open already.
      unopened: full ? triage.unopened || 0 : undefined,
      maintenance: Object.entries(object(operations) ? operations : {}).filter(([name, v]) => v?.active === true && (full || visible.has(name)))
        .map(([network, v]) => ({ network, ...(full ? { operations: Array.isArray(v.operations) ? v.operations : [] } : {}) })),
      counts: { new: full ? count('new') + count('worse') : listing(of('new'), false).length, working: count('working'), fixed: count('fixed'), needsYou: count('needs_you'), noted: count('noted'),
        known: of('known').length, expected: of('expected').length, held: of('held').length, ...(full ? { muted: of('muted').length } : {}), review: of('review').length, settling, faults: seen.length },
      settleSeconds: Math.round(settleMs / 1000),
      incidents, ...(full ? {} : { new: listing(of('new'), false) }),
      known, knownOpen: full ? undefined : listing([...of('known'), ...of('expected')], false),
      held: listing(of('held'), full), muted: full ? listing(of('muted'), true) : undefined, review: listing(of('review'), full),
      ended: full ? triage.ended.slice(-50).reverse().map((e) => ({ id: e.id, title: e.title, kind: e.kind, severity: e.severity, openedAt: e.openedAt, endedAt: e.endedAt, outcome: e.outcome, ledger: e.ledger })) : [] };
    if (!full) { if (memo.size > 50) memo.clear(); memo.set(key, { at: now, value: answer }); }
    return answer;
  }

  const openEpisode = (id) => {
    const found = refresh().triage.episodes.find((e) => e.id === id);
    if (!found) throw Object.assign(new Error('No open incident has this id'), { status: 404 });
    return found;
  };
  // The patterns an incident is filed under: every fault it has now, and with
  // `wide` everything else of its kind. A fault held for a change in progress
  // is one it has now: the hold says when to look at it, not whether it is
  // known, and whoever looked while it was open may file it after the hold began.
  // A held fault is filed as it last counted (`asCounted`), so it cannot lift a
  // ceiling by being restarted. One that reads above that stays held, marked as
  // filed, and is known or new when the hold ends, by what it reads then. A
  // held fault that an entry names at that level already is left out: filing
  // it again would add nothing.
  const patternsOf = (id, wide) => {
    const episode = openEpisode(id), { sorted, entries } = refresh();
    const faults = sorted.filter((s) => episode.issues.includes(s.issue.id) && (s.pile === 'new' || (s.pile === 'held' && !filedAsCounted(episode, s.issue, entries))))
      .map((s) => (s.pile === 'held' ? asCounted(episode, s.issue) : s.issue));
    if (!faults.length) throw Object.assign(new Error('This incident has no open fault to file'), { status: 409 });
    // A name is taken as written, and `*` in a pattern means "anything": a
    // fault with one in its name would be filed wider than it is.
    if (faults.some((i) => [i.scope, i.target, i.code, i.evidence?.repo, i.evidence?.jobName].some((v) => typeof v === 'string' && v.includes('*'))))
      throw Object.assign(new Error('A fault of this incident has * in its name; file it with patterns written out'), { status: 409 });
    const current = faults.map(groupOf);
    // One pattern per thing named, at the highest ceiling any of its faults has.
    const unique = (list) => {
      const out = new Map();
      for (const p of list) { const key = JSON.stringify({ ...p, severity: undefined }), had = out.get(key); if (!had || rank(p.severity) > rank(had.severity)) out.set(key, p); }
      return [...out.values()];
    };
    // Checked like patterns that were written out: what is saved must load again.
    const checked = (list) => {
      if (list.length > MAX_PATTERNS) throw Object.assign(new Error(`This incident has more than ${MAX_PATTERNS} different faults; file it with patterns written out`), { status: 409 });
      try { return list.map(validPattern); } catch (e) { throw Object.assign(new Error(`A fault of this incident cannot be filed by name (${e.message}); file it with patterns written out`), { status: 409 }); }
    };
    return { title: episode.title, match: checked(unique(current.map((g) => g.exact))), covers: wide ? checked(unique(current.map((g) => g.wide).filter(Boolean))) : [] };
  };
  const total = (entries) => entries.reduce((n, e) => n + e.match.length + e.covers.length, 0);
  const roomFor = (entries) => { if (total(entries) > MAX_TOTAL_PATTERNS) throw new Error('The known list holds too many patterns; remove entries that no longer apply'); };

  // "This is known": by an incident on the page, or by patterns written out.
  // `worker`: filed by the triage worker, not by a person.
  function file(body, by, { worker = false } = {}) {
    if (!object(body)) throw new Error('a JSON object is needed');
    const now = clock(), reason = reasonOf(body.reason);
    const from = body.incident !== undefined ? patternsOf(str(body.incident), body.wide === true) : { title: str(body.title).slice(0, 300), match: patterns(body.match, 1), covers: patterns(body.covers || [], 0) };
    let until = null;
    if (body.until !== undefined && body.until !== null) {
      until = time(body.until);
      if (!until || Date.parse(until) <= now || Date.parse(until) > now + 366 * 24 * 3600_000) throw new Error('until is a time within the next year');
    }
    const entries = loadKnown();
    if (entries.length >= MAX_ENTRIES) throw new Error('The known list is full; remove entries that no longer apply');
    const entry = { id: hash(now, reason, from.match, Math.random()).slice(0, 12), title: from.title || reason.slice(0, 80), reason, match: from.match, covers: from.covers,
      standing: body.standing === true, until, by: str(by).slice(0, 39), worker: worker === true, at: iso(now), idleSince: null };
    roomFor([...entries, entry]);
    saveKnown([...entries, entry]);
    log({ event: 'triage-known-filed', entry: entry.id, by: entry.by, patterns: entry.match.length + entry.covers.length, at: entry.at });
    refresh(); changed();
    return entry;
  }
  // "This follows from that": put an incident, or patterns, under an entry as
  // expected. Whoever filed the entry, or an administrator, can amend its reason
  // in the same call; the worker cannot reword an entry that is not its own.
  function attach(id, body, by, { worker = false } = {}) {
    if (!object(body)) throw new Error('a JSON object is needed');
    const entries = loadKnown(), entry = entries.find((e) => e.id === id);
    if (!entry) throw Object.assign(new Error('No known entry has this id'), { status: 404 });
    if (worker && (body.reason !== undefined || body.standing !== undefined) && !(entry.worker && entry.by === by))
      throw Object.assign(new Error('The worker changes the reason and keeping only of entries it filed'), { status: 403 });
    let add = [];
    if (body.incident !== undefined) { const from = patternsOf(str(body.incident), body.wide === true); add = [...from.match, ...from.covers]; }
    else if (body.covers !== undefined) add = patterns(body.covers, 1);
    const have = new Set(entry.covers.map((p) => JSON.stringify(p)));
    entry.covers = [...entry.covers, ...add.filter((p) => !have.has(JSON.stringify(p)))];
    if (entry.covers.length > MAX_PATTERNS) throw new Error('This entry covers too much; file a new one');
    if (body.reason !== undefined) entry.reason = reasonOf(body.reason);
    if (body.standing !== undefined) entry.standing = body.standing === true;
    Object.assign(entry, { changedBy: str(by).slice(0, 39), changedAt: iso(clock()) });
    roomFor(entries);
    saveKnown(entries);
    log({ event: 'triage-known-changed', entry: id, by: entry.changedBy, covers: entry.covers.length, at: entry.changedAt });
    refresh(); changed();
    return entry;
  }
  // `token` is the id of the API token the account acted through, when it did.
  function remove(id, by, token) {
    const entries = loadKnown();
    if (!entries.some((e) => e.id === id)) throw Object.assign(new Error('No known entry has this id'), { status: 404 });
    saveKnown(entries.filter((e) => e.id !== id));
    log({ event: 'triage-known-removed', entry: id, by: str(by).slice(0, 39), ...(token ? { token: str(token).slice(0, 16) } : {}), at: iso(clock()) });
    refresh(); changed();
  }

  // What the worker did about an incident. The Slack thread and the worker's
  // own thread are kept once given, so a later report need not repeat them.
  function report(id, body, by) {
    if (!object(body)) throw new Error('a JSON object is needed');
    if (!STATES.includes(body.state)) throw new Error(`state is one of ${STATES.join(', ')}`);
    if (body.summary !== undefined && (typeof body.summary !== 'string' || body.summary.length > 2000)) throw new Error('summary is text of at most 2000 characters');
    let slack;
    if (body.slack !== undefined) {
      if (!object(body.slack) || !/^[CDG][A-Z0-9]{6,14}$/.test(body.slack.channel) || !/^\d{6,12}\.\d{1,8}$/.test(body.slack.ts)) throw new Error('slack is a channel id and a message ts');
      slack = { channel: body.slack.channel, ts: body.slack.ts };
    }
    if (body.thread !== undefined && (typeof body.thread !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(body.thread))) throw new Error('thread is an id');
    const episode = openEpisode(id), now = clock();
    const read = body.revision === undefined ? episode.revision : body.revision;
    if (!Number.isSafeInteger(read) || read < 1 || read > episode.revision) throw new Error('revision is the one the incident was read at');
    const triage = loadTriage(), e = triage.episodes.find((x) => x.id === id), old = e.ledger;
    // A report that arrives late does not take back what a later one covered.
    const revision = Math.max(read, old?.revision ?? 0);
    e.ledger = { state: body.state, revision, summary: body.summary ?? old?.summary ?? '', slack: slack ?? old?.slack ?? null, thread: body.thread ?? old?.thread ?? null,
      by: str(by).slice(0, 39), at: iso(now), since: old?.state === body.state ? old.since || old.at : iso(now) };
    // Still unattended when the incident moved on after it was read; the wake
    // for that has been sent, so the list of those woken for stays as it is.
    triage.woken = [...new Set([...triage.woken, ...unattended(triage.episodes)])].slice(-MAX_OPEN);
    saveTriage(triage);
    log({ event: 'triage-report', incident: id, state: body.state, revision, by: e.ledger.by, at: e.ledger.at });
    refresh(); changed();
    // `revision`: where the incident is now. Higher than the ledger's: look again.
    return { ledger: e.ledger, revision: e.revision };
  }

  // Worker tokens, as digests: this host can check one and cannot use one.
  //   { "schemaVersion": 1, "workers": { "<id>": "<sha256 of its token, hex>" } }
  let cache = { key: null, workers: [] };
  const workers = () => {
    if (!workersFile) return [];
    let key;
    try { const st = statSync(workersFile); key = `${st.mtimeMs}|${st.size}|${st.ino}`; } catch { key = 'absent'; }
    if (key === cache.key) return cache.workers;
    let list = [];
    if (key !== 'absent') {
      try {
        const doc = JSON.parse(readFileSync(workersFile, 'utf8'));
        if (doc?.schemaVersion !== 1 || !object(doc.workers)) throw new Error('schemaVersion 1 and a workers object are required');
        list = Object.entries(doc.workers).map(([id, digest]) => {
          if (!/^[a-z][a-z0-9-]{0,38}$/.test(id) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('workers map an id to the sha256 of its token');
          return { id, digest: Buffer.from(digest, 'hex') };
        });
      } catch (e) { list = []; log({ event: 'triage-workers-invalid', error: String(e.message).slice(0, 200), at: iso(clock()) }); }
    }
    cache = { key, workers: list };
    return list;
  };
  // Who a bearer token belongs to, or null. No early exit.
  function workerOf(authorization) {
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization || '')?.[1];
    const digest = createHash('sha256').update(token || '').digest();
    let found = null;
    for (const w of workers()) if (timingSafeEqual(w.digest, digest) && token) found = w.id;
    if (found) workerSeenAt = clock();
    return found;
  }

  return { refresh, view, file, attach, remove, report, workerOf };
}
