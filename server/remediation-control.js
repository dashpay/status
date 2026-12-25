// The administrator's remediation switch and per-target policy. The web process
// writes this file and triage reads it. In memory, `dispatch` is the master
// repair switch (`on` or `off`, default `off`), and `policy` controls each
// network, CI host, CI queue/job repo, AWS class, website or release task:
//
//   mute     do not open an incident, wake the worker, or announce in Slack
//   observe  open and diagnose read-only (no live changes)
//   repair   open, diagnose and repair when the master switch is also ON
//
// One node of a network can have a row of its own
// (`network:<network>:node:<node>`): `mute` or `observe`, never `repair`. It
// takes away from what the network's row allows for that node and adds
// nothing, and it may carry an end time (`policy.until`), after which it is not
// in force. Triage keeps such a node's faults apart from the rest of its
// network's incident (server/triage.js).
//
// In the file the master switch is `master`, and `dispatch` is what the release
// before this one may read: that release knows no policy, and takes `dispatch:
// "on"` to mean "repair everything, nothing muted". So `dispatch` is written
// "on" only when that is what the policy says too (legacyDispatch), and "off"
// otherwise: after a rollback nothing is repaired that was not allowed. A file
// without `master` is that release's own, and its `dispatch` is the master.
// `master` is left out when it says the same as `dispatch`, so a switch that is
// off writes the file exactly as that release did.
//
// `updatedBy` is the account of the last change. `updatedVia` is there only
// when that change came through an API token: the token's id. The release
// before this one does not know the field and writes the file without it.
//
// `seq` counts the changes. `clearSeq` belonged to the retired receiver's queue
// and is carried as it is so the previous release can still read the file.
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';

export const MODES = Object.freeze(['mute', 'observe', 'repair']);
// What a node's row may say: `repair` there would look like a setting and be
// none, since the row only ever takes away.
export const NODE_MODES = Object.freeze(['mute', 'observe']);
// How far ahead a row's end time may be, as for a known entry (server/triage.js).
const UNTIL_MAX_MS = 366 * 24 * 3600_000;
export const DEFAULT_KEYS = Object.freeze(['network', 'devnet', 'ci', 'aws', 'website', 'maintenance']);
export const MAX_TARGETS = 200;
// Which of two modes leaves the agent less to do.
const STRICT = { mute: 0, observe: 1, repair: 2 };

const path = (dataDir) => join(dataDir, 'remediation-control.json');
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, size) => (typeof v === 'string' ? v.slice(0, size) : null);
const time = (v) => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
// A row's end time: ISO 8601 written out with its zone (`Z` or an offset), or
// nothing. `Date.parse` takes much more ("2027", "Jan 2 2027"), and a time
// without a zone would be read in this host's own. A day its month does not
// have (02-30) is refused as well, not moved into the next month.
const ZONED = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const UNTIL_FORM = '2027-01-02T12:00:00Z or 2027-01-02T15:00:00+03:00';
const when = (v) => {
  const m = typeof v === 'string' ? ZONED.exec(v) : null;
  if (!m || !Number.isFinite(Date.parse(v))) return null;
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return day.getUTCMonth() === +m[2] - 1 && day.getUTCDate() === +m[3] ? new Date(v).toISOString() : null;
};
// An API token's id (server/api-tokens.js), or nothing.
const tokenId = (v) => (typeof v === 'string' && /^[a-f0-9]{8}$/.test(v) ? v : null);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');

// A key is refused unless something can carry that name: a key that can never
// match (`network:Mainnet`) would look like a setting and be none.
const NETWORK = /^[a-z][a-z0-9-]{0,62}$/; // a network's name (shared/settings.js)
const CI_HOST = /^[a-z0-9][a-z0-9-]{0,39}$/; // a CI reporter's id (server/ci.js)
const NODE = /^[a-z0-9][a-z0-9._-]{0,62}$/; // a host's name within its network (agent/discover.js)
const HOST = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const AWS_EXACT = new Set(['aws:alarm', 'aws:health', 'aws:idle', 'aws:monitor', 'aws:egress']);
const WEBSITE_EXACT = new Set(['website:pages', 'website:monitor']);
const MAINT_EXACT = new Set(['maintenance:platform', 'maintenance:core', 'maintenance:tenderdash']);
const CI_EXACT = new Set(['ci:host', 'ci:queue', 'ci:job']);

// The fault codes a sub-target stands for (server/incidents.js). A code that is
// in none of these lists is one nobody has made a choice about: it goes by its
// area's default, never by a sub-target that happens to be the last in line.
const CI_HOST_CODES = ['reporter_missing', 'reporter_stale', 'runner_offline', 'disk_pressure', 'memory_pressure'];
const AWS_MONITOR_CODES = ['aws_stale', 'aws_collection_failed', 'aws_health_missing'];
const AWS_IDLE_CODES = ['idle_volume', 'idle_address'];
const AWS_HEALTH_CODES = ['aws_instance_impaired', 'aws_scheduled_event', 'aws_scaling_control'];
const AWS_EGRESS_CODES = ['aws_egress'];
const PAGE_CODES = ['page_unreachable', 'page_shape', 'page_challenged', 'site_challenged'];
const MAINT_CODES = { platform_release_compatibility: 'maintenance:platform', core_release_compatibility: 'maintenance:core', tenderdash_release_compatibility: 'maintenance:tenderdash' };
// Network faults go by their network whatever the code: listed for the test
// that every code monitoring can raise has a place here.
const NETWORK_CODES = ['collector_stale', 'discovery_failed', 'host_health', 'endpoint_failed'];
// The network faults that are one node's own (their target is the node): what a
// node's row is about. An endpoint, the collector and discovery are nobody's node.
const NODE_CODES = ['host_health'];
export const KNOWN_CODES = Object.freeze([...NETWORK_CODES, ...CI_HOST_CODES, 'queue_wait', 'queue_stale', 'job_failed', ...AWS_MONITOR_CODES, ...AWS_IDLE_CODES, ...AWS_HEALTH_CODES, ...AWS_EGRESS_CODES, 'aws_alarm',
  'website_stale', ...PAGE_CODES, ...Object.keys(MAINT_CODES)]);

const validRepo = (v) => REPO.test(v) && !v.split('/').some((p) => p === '.' || p === '..');
const validAlarm = (v) => v.length >= 1 && v.length <= 128 && !v.includes('*') && ![...v].some((ch) => ch.charCodeAt(0) < 32);

export function defaultPolicy() {
  return {
    defaults: { network: 'observe', devnet: 'observe', ci: 'observe', aws: 'observe', website: 'observe', maintenance: 'observe' },
    targets: {},
  };
}

// The network and the node a node's row names (`network:<network>:node:<node>`),
// or null for any other key.
export function nodeOf(key) {
  const m = typeof key === 'string' && key.length <= 220 ? /^network:([^:]+):node:([^:]+)$/.exec(key) : null;
  return m && NETWORK.test(m[1]) && NODE.test(m[2]) ? { network: m[1], node: m[2] } : null;
}
const modesOf = (key) => (nodeOf(key) ? NODE_MODES : MODES);

// The nodes that have a row of their own, of one network or of all of them:
// what a repair of anything else there has to leave out.
export function nodeRows(policy, network = null) {
  const rows = [];
  for (const [key, mode] of Object.entries(policy?.targets || {})) {
    const named = nodeOf(key);
    if (named && (network === null || named.network === network)) rows.push({ key, ...named, mode, ...(policy.until?.[key] ? { until: policy.until[key] } : {}) });
  }
  return rows.sort((a, b) => a.key.localeCompare(b.key));
}

export function validTargetKey(key) {
  if (typeof key !== 'string' || key.length < 3 || key.length > 220) return false;
  if (CI_EXACT.has(key) || AWS_EXACT.has(key) || WEBSITE_EXACT.has(key) || MAINT_EXACT.has(key)) return true;
  if (key.startsWith('network:')) return NETWORK.test(key.slice('network:'.length)) || !!nodeOf(key);
  if (key.startsWith('ci:host:')) return CI_HOST.test(key.slice('ci:host:'.length));
  if (key.startsWith('ci:queue:')) return validRepo(key.slice('ci:queue:'.length));
  if (key.startsWith('ci:job:')) return validRepo(key.slice('ci:job:'.length));
  if (key.startsWith('aws:alarm:')) return validAlarm(key.slice('aws:alarm:'.length));
  if (key.startsWith('website:')) return HOST.test(key.slice('website:'.length));
  return false;
}

export function validPolicy(input) {
  if (!object(input)) throw new Error('policy must be an object');
  const unknownTop = Object.keys(input).find((k) => !['defaults', 'targets', 'until'].includes(k));
  if (unknownTop) throw new Error(`policy has no field ${JSON.stringify(unknownTop).slice(0, 40)}`);
  const defaults = { ...defaultPolicy().defaults };
  if (input.defaults !== undefined) {
    if (!object(input.defaults)) throw new Error('policy.defaults must be an object');
    for (const [k, v] of Object.entries(input.defaults)) {
      if (!DEFAULT_KEYS.includes(k)) throw new Error(`unknown policy default ${JSON.stringify(k).slice(0, 40)}`);
      if (!MODES.includes(v)) throw new Error(`policy default ${k} must be one of ${MODES.join(', ')}`);
      defaults[k] = v;
    }
  }
  const targets = {};
  if (input.targets !== undefined) {
    if (!object(input.targets)) throw new Error('policy.targets must be an object');
    const entries = Object.entries(input.targets);
    if (entries.length > MAX_TARGETS) throw new Error(`policy.targets holds at most ${MAX_TARGETS} overrides`);
    for (const [k, v] of entries) {
      if (!validTargetKey(k)) throw new Error(`invalid policy target ${JSON.stringify(k).slice(0, 60)}`);
      if (!modesOf(k).includes(v)) throw new Error(`policy target ${k} must be one of ${modesOf(k).join(', ')}`);
      targets[k] = v;
    }
  }
  // End times, for rows of nodes that are in this policy. Left out when there is none.
  const until = {};
  if (input.until !== undefined) {
    if (!object(input.until)) throw new Error('policy.until must be an object');
    for (const [k, v] of Object.entries(input.until)) {
      if (!nodeOf(k) || !Object.hasOwn(targets, k)) throw new Error(`policy.until names ${JSON.stringify(k).slice(0, 60)}, which is no node's row of this policy`);
      if (!when(v)) throw new Error(`policy.until of ${k} must be a time written with its zone, as ${UNTIL_FORM}`);
      until[k] = when(v);
    }
  }
  return { defaults, targets, ...(Object.keys(until).length ? { until } : {}) };
}

// A policy somebody edited by hand, read entry by entry: what is valid is kept
// (a mute must not vanish because of a typing error two lines below it), and
// what is not is named in `damaged`. Nothing is written through here.
// `expired`: the rows of nodes whose end time is at or before `now`. They are
// not in force and not in the policy that is returned, so the next write
// leaves them out of the file. Nothing runs at that time: it is read here, on
// every look, as a known entry's date is.
function salvagePolicy(input, now) {
  const policy = defaultPolicy(), damaged = [], until = {}, expired = [];
  for (const k of Object.keys(input)) if (!['defaults', 'targets', 'until'].includes(k)) damaged.push(k);
  for (const [part, valid] of [['defaults', (k, v) => DEFAULT_KEYS.includes(k) && MODES.includes(v)], ['targets', (k, v) => validTargetKey(k) && modesOf(k).includes(v)]]) {
    if (input[part] === undefined) continue;
    if (!object(input[part])) { damaged.push(part); continue; }
    for (const [k, v] of Object.entries(input[part]).slice(0, MAX_TARGETS)) {
      if (valid(k, v)) policy[part][k] = v; else damaged.push(`${part}.${k}`);
    }
    if (Object.keys(input[part]).length > MAX_TARGETS) damaged.push(`${part} beyond the first ${MAX_TARGETS}`);
  }
  if (input.until !== undefined) {
    if (!object(input.until)) damaged.push('until');
    else for (const [k, v] of Object.entries(input.until).slice(0, MAX_TARGETS)) {
      if (nodeOf(k) && Object.hasOwn(policy.targets, k) && when(v)) until[k] = when(v); else damaged.push(`until.${k}`);
    }
  }
  for (const [k, end] of Object.entries(until)) {
    if (Date.parse(end) > now) continue;
    delete policy.targets[k]; delete until[k]; expired.push(k);
  }
  if (Object.keys(until).length) policy.until = until;
  return { policy, damaged: damaged.slice(0, 20).map((k) => String(k).slice(0, 80)), expired };
}

export function hasCustomPolicy(policy) {
  if (!policy) return false;
  return DEFAULT_KEYS.some((k) => policy.defaults?.[k] && policy.defaults[k] !== 'observe') || Object.keys(policy.targets || {}).length > 0;
}

// What the release before this one may read as its switch. It repairs every
// incident when it reads "on", so it reads "on" only when the policy allows
// every target repair: each default, each override, and every mainnet network
// by its own name (none of them inherits repair): `mainnet`, and whatever
// else `mainnets` names as of this write. Anything else, "off".
export function legacyDispatch(control, mainnets = []) {
  const p = control.policy || defaultPolicy();
  const everything = DEFAULT_KEYS.every((k) => p.defaults?.[k] === 'repair') && Object.values(p.targets || {}).every((v) => v === 'repair')
    && [...new Set(['mainnet', ...mainnets])].every((name) => p.targets?.[`network:${name}`] === 'repair');
  return control.dispatch === 'on' && everything ? 'on' : 'off';
}

// The switch is not put on over a policy with entries that cannot be read:
// the write would drop them, and one of them may be the entry that said no.
function refuseOnOverDamage(c, dispatch) {
  if (dispatch === 'on' && c.damaged?.length) throw new Error(`the policy file has entries that cannot be read (${c.damaged.join(', ')}); save the policy first, then switch repair on`);
}

// A row is not set for a node the console does not know: a name that is one
// character off (`hp-masternode-02`) would set nothing apart and still look
// like a setting. `names`: the nodes of that network, or null for no such
// network. The refusal says which names come closest.
function refuseUnknownNode(key, { network, node }, names) {
  if (!Array.isArray(names)) throw new Error(`policy target ${key}: the console has no network ${network}`);
  if (names.includes(node)) return;
  // How many characters have to be changed, added or taken away to get from one name to the other.
  const apart = (name) => {
    let row = Array.from({ length: node.length + 1 }, (unused, i) => i);
    for (let i = 1; i <= name.length; i += 1) {
      const next = [i];
      for (let j = 1; j <= node.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (name[i - 1] === node[j - 1] ? 0 : 1));
      row = next;
    }
    return row[node.length];
  };
  const near = names.map((name) => [apart(name), name]).sort((a, b) => a[0] - b[0]).slice(0, 3).map(([, name]) => name);
  throw new Error(`policy target ${key}: the console knows no node ${node} on ${network} (${names.length ? `of its ${names.length}, the names closest to it: ${near.join(', ')}` : 'it knows none of its nodes at the moment'})`);
}

function emptyControl() {
  return { schemaVersion: 1, seq: 0, dispatch: 'off', clearSeq: 0, policy: defaultPolicy() };
}

// `now`: the time a node's row with an end time is read at (salvagePolicy).
// `expired` in the answer names the rows that have ended and are still in the file.
export function loadControl(dataDir, now = Date.now()) {
  const c = readJSON(path(dataDir));
  // A missing or malformed file means OFF and default observe-only policy, never an implicit ON or repair.
  if (!c || !count(c.seq) || !count(c.clearSeq) || c.clearSeq > c.seq || !['on', 'off'].includes(c.dispatch)) return emptyControl();
  if (c.master !== undefined && !['on', 'off'].includes(c.master)) return emptyControl();
  let policy = defaultPolicy(), damaged = [], expired = [];
  if (c.policy !== undefined) {
    if (!object(c.policy)) return emptyControl();
    ({ policy, damaged, expired } = salvagePolicy(c.policy, now));
  }
  // A policy with entries that cannot be read allows no repair until somebody
  // has saved it again: the entry that is wrong may be the one that said no.
  return {
    schemaVersion: 1, seq: c.seq, dispatch: damaged.length ? 'off' : c.master ?? c.dispatch, clearSeq: c.clearSeq,
    updatedAt: time(c.updatedAt), updatedBy: text(c.updatedBy, 39), ...(tokenId(c.updatedVia) ? { updatedVia: c.updatedVia } : {}), policy, ...(damaged.length ? { damaged } : {}),
    ...(expired.length ? { expired } : {}),
  };
}

function persist(dataDir, next, mainnets, now) {
  const legacy = legacyDispatch(next, mainnets);
  const doc = {
    schemaVersion: 1, seq: next.seq, dispatch: legacy, clearSeq: next.clearSeq,
    updatedAt: next.updatedAt, updatedBy: next.updatedBy, ...(tokenId(next.updatedVia) ? { updatedVia: next.updatedVia } : {}),
    ...(next.dispatch === legacy ? {} : { master: next.dispatch }),
    ...(hasCustomPolicy(next.policy) ? { policy: next.policy } : {}),
  };
  writeAtomic(path(dataDir), JSON.stringify(doc));
  // `dropped`: entries of a hand-edited policy that could not be read and are gone with this write.
  return { ...loadControl(dataDir, now), ...(next.damaged?.length ? { dropped: next.damaged } : {}) };
}

// `mainnets` (here and in updatePolicy): the networks of chain type mainnet,
// for what the release before may read (legacyDispatch). `token`: the id of
// the API token the change came through, when it was no browser session. It is
// set by every write, so a later change in the browser takes it away again.
export function setDispatch(dataDir, enabled, actor, now = Date.now(), { mainnets = [], token = null } = {}) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
  const c = loadControl(dataDir, now);
  refuseOnOverDamage(c, enabled ? 'on' : 'off');
  return persist(dataDir, { ...c, seq: c.seq + 1, dispatch: enabled ? 'on' : 'off', updatedAt: new Date(now).toISOString(), updatedBy: text(actor, 39), updatedVia: tokenId(token) }, mainnets, now);
}

// Update the remediation policy: a partial merge, or with `replace` (the PUT
// route) the whole policy. Setting a target to `null` clears its override so it
// inherits from its parent again. `replace` is the route's to say, never the
// request's: a field of that name in the body is refused like any unknown one.
// `until` gives the row of a node an end time, or with `null` takes it away:
// `{ targets: { "network:testnet:node:hp-masternode-2": "observe" },
//    until: { "network:testnet:node:hp-masternode-2": "2027-01-01T12:00:00Z" } }`.
// The end time stays when the row's mode is changed and goes when the row is cleared.
// `nodes`: what the console knows of a network at this moment, `(network) =>`
// the names of its nodes, or null when it has no such network. With it the row
// of a node is set only for a node that is there (refuseUnknownNode). A row
// that is in the policy already and is sent again as it is, is kept: a policy
// read and sent back whole is not refused over a node that has gone since.
// The file itself is read by form alone (salvagePolicy): what the console
// knows changes from one look to the next, and a row must not come and go as
// an entry that cannot be read. A row there that names no known node is in
// force for nothing, and triage says so (server/triage.js, `known: false`).
export function updatePolicy(dataDir, patch, actor, now = Date.now(), { replace = false, mainnets = [], token = null, nodes = null } = {}) {
  if (!object(patch)) throw new Error('a JSON object is needed');
  const unknown = Object.keys(patch).find((k) => !['enabled', 'dispatch', 'defaults', 'targets', 'until'].includes(k));
  if (unknown) throw new Error(`unknown field ${JSON.stringify(unknown).slice(0, 40)}`);
  const c = loadControl(dataDir, now);
  let dispatch = c.dispatch;
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new Error('enabled must be true or false');
  if (patch.dispatch !== undefined && !['on', 'off'].includes(patch.dispatch)) throw new Error('dispatch must be on or off');
  if (patch.enabled !== undefined && patch.dispatch !== undefined && (patch.enabled ? 'on' : 'off') !== patch.dispatch) throw new Error('enabled and dispatch say different things');
  if (patch.enabled !== undefined) dispatch = patch.enabled ? 'on' : 'off';
  else if (patch.dispatch !== undefined) dispatch = patch.dispatch;
  // The same refusal as the switch's own route: this write would drop the
  // entries that cannot be read and put repair on in one step.
  refuseOnOverDamage(c, dispatch);
  const nextDefaults = replace ? { ...defaultPolicy().defaults } : { ...c.policy.defaults };
  if (patch.defaults !== undefined) {
    if (!object(patch.defaults)) throw new Error('defaults must be an object');
    for (const [k, v] of Object.entries(patch.defaults)) {
      if (!DEFAULT_KEYS.includes(k)) throw new Error(`unknown policy default ${JSON.stringify(k).slice(0, 40)}`);
      if (!MODES.includes(v)) throw new Error(`policy default ${k} must be one of ${MODES.join(', ')}`);
      nextDefaults[k] = v;
    }
  }
  const nextTargets = replace ? {} : { ...c.policy.targets };
  const nextUntil = replace ? {} : { ...c.policy.until };
  if (patch.targets !== undefined) {
    if (!object(patch.targets)) throw new Error('targets must be an object');
    for (const [k, v] of Object.entries(patch.targets)) {
      if (!validTargetKey(k)) throw new Error(`invalid policy target ${JSON.stringify(k).slice(0, 60)}`);
      if (v === null) { delete nextTargets[k]; delete nextUntil[k]; continue; }
      // A node's row takes away from its network's and adds nothing: `repair` is refused there.
      if (!modesOf(k).includes(v)) throw new Error(`policy target ${k} must be one of ${modesOf(k).join(', ')}${nodeOf(k) ? ' (a node is repaired by its network\'s row: clear this one with null)' : ''}`);
      if (nodeOf(k) && typeof nodes === 'function' && c.policy.targets[k] !== v) refuseUnknownNode(k, nodeOf(k), nodes(nodeOf(k).network));
      nextTargets[k] = v;
    }
  }
  if (patch.until !== undefined) {
    if (!object(patch.until)) throw new Error('until must be an object');
    for (const [k, v] of Object.entries(patch.until)) {
      if (!nodeOf(k)) throw new Error(`until is for the row of a node (network:<network>:node:<node>), not for ${JSON.stringify(k).slice(0, 60)}`);
      if (v === null) { delete nextUntil[k]; continue; }
      const end = when(v);
      if (!end) throw new Error(`until of ${k} must be a time written with its zone, as ${UNTIL_FORM}`);
      if (Date.parse(end) <= now || Date.parse(end) > now + UNTIL_MAX_MS) throw new Error(`until of ${k} must be a time within the next year`);
      if (!Object.hasOwn(nextTargets, k)) throw new Error(`until of ${k}: that node has no row; set it to ${NODE_MODES.join(' or ')} in the same request`);
      nextUntil[k] = end;
    }
  }
  const policy = validPolicy({ defaults: nextDefaults, targets: nextTargets, until: nextUntil });
  return persist(dataDir, { ...c, seq: c.seq + 1, dispatch, policy, updatedAt: new Date(now).toISOString(), updatedBy: text(actor, 39), updatedVia: tokenId(token) }, mainnets, now);
}

// The specificity chain for one monitoring issue, ordered from most specific
// target key to its fallback area default. `limits` are further chains the
// issue is also held to: the stricter answer wins (resolveIssuePolicy).
// `inherits: false`: repair must be set on the first key itself.
export function policyChainFor(issue, { devnets = [], mainnets = [] } = {}) {
  const domain = str(issue?.domain), scope = str(issue?.scope), target = str(issue?.target), code = str(issue?.code);
  const e = object(issue?.evidence) ? issue.evidence : {};
  const t = (key) => ({ kind: 'target', key });
  const d = (key) => ({ kind: 'default', key });
  const has = (list, name) => (list instanceof Set ? list.has(name) : (list || []).includes(name));

  if (domain === 'network') {
    const isDevnet = has(devnets, scope) || scope.startsWith('devnet-');
    const key = scope && validTargetKey(`network:${scope}`) ? `network:${scope}` : null;
    // Mainnet is repaired only when somebody said so for mainnet: a default
    // that says "repair" is about the networks nobody named.
    const mainnet = scope === 'mainnet' || has(mainnets, scope);
    // What was said of one node by name holds for that node's own faults when
    // it is stricter than what its network's row says. `node` marks the
    // answer as the node's (resolveIssuePolicy), so that triage can keep the
    // fault apart from the rest of the network's incident.
    const nodeKey = key && NODE_CODES.includes(code) && validTargetKey(`${key}:node:${target}`) ? `${key}:node:${target}` : null;
    return { key: key || (isDevnet ? 'devnet' : 'network'), chain: [...(key ? [t(key)] : []), d(isDevnet ? 'devnet' : 'network')], ...(mainnet ? { inherits: false } : {}),
      ...(nodeKey ? { limits: [[{ ...t(nodeKey), node: target }]] } : {}) };
  }
  if (domain === 'ci') {
    const repoRaw = str(e.repo) || target.split('/').slice(0, 2).join('/');
    const repo = validRepo(repoRaw) ? repoRaw : null;
    const hostKey = scope && validTargetKey(`ci:host:${scope}`) ? `ci:host:${scope}` : null;
    // What was said about one host by name holds for whatever else happens on it.
    const host = hostKey ? [[t(hostKey)]] : [];
    if (code === 'queue_wait') {
      const key = repo ? `ci:queue:${repo}` : 'ci:queue';
      return { key, chain: [...(repo ? [t(`ci:queue:${repo}`)] : []), t('ci:queue'), d('ci')] };
    }
    if (code === 'queue_stale') return { key: 'ci:queue', chain: [t('ci:queue'), d('ci')] };
    if (code === 'job_failed') {
      const key = repo ? `ci:job:${repo}` : 'ci:job';
      // A job that ran on one of our hosts (not on GitHub's) is also held to
      // what was set for that host: by name as it is, and by the row for all
      // hosts at Observe at the strictest (that row is about faults of hosts,
      // and muting those does not mute what fails on them).
      const ran = scope && scope !== 'github' ? [[...(hostKey ? [t(hostKey)] : []), { ...t('ci:host'), atStrictest: 'observe' }]] : [];
      return { key, chain: [...(repo ? [t(`ci:job:${repo}`)] : []), t('ci:job'), d('ci')], limits: ran };
    }
    if (CI_HOST_CODES.includes(code)) return { key: hostKey || 'ci:host', chain: [...(hostKey ? [t(hostKey)] : []), t('ci:host'), d('ci')] };
    return { key: 'ci', chain: [d('ci')], limits: host };
  }
  if (domain === 'aws') {
    if (code === 'aws_alarm') {
      const alarmKey = target && validTargetKey(`aws:alarm:${target}`) ? `aws:alarm:${target}` : null;
      return { key: alarmKey || 'aws:alarm', chain: [...(alarmKey ? [t(alarmKey)] : []), t('aws:alarm'), d('aws')] };
    }
    if (AWS_IDLE_CODES.includes(code)) return { key: 'aws:idle', chain: [t('aws:idle'), d('aws')] };
    if (AWS_MONITOR_CODES.includes(code)) return { key: 'aws:monitor', chain: [t('aws:monitor'), d('aws')] };
    if (AWS_HEALTH_CODES.includes(code)) return { key: 'aws:health', chain: [t('aws:health'), d('aws')] };
    // Repairing data transfer out means cutting somebody off: as with mainnet,
    // that is allowed only when somebody said so for this target by name.
    if (AWS_EGRESS_CODES.includes(code)) return { key: 'aws:egress', chain: [t('aws:egress'), d('aws')], inherits: false };
    return { key: 'aws', chain: [d('aws')] };
  }
  if (domain === 'website') {
    if (code === 'website_stale') return { key: 'website:monitor', chain: [t('website:monitor'), d('website')] };
    const siteKey = scope && validTargetKey(`website:${scope}`) ? `website:${scope}` : null;
    if (PAGE_CODES.includes(code)) return { key: siteKey || 'website:pages', chain: [...(siteKey ? [t(siteKey)] : []), t('website:pages'), d('website')] };
    return { key: 'website', chain: [d('website')], limits: siteKey ? [[t(siteKey)]] : [] };
  }
  if (domain === 'maintenance') {
    const sub = MAINT_CODES[code] || null;
    return { key: sub || 'maintenance', chain: [...(sub ? [t(sub)] : []), d('maintenance')] };
  }
  return { key: domain || 'unknown', chain: [] };
}

// Resolve what mode and repair permission apply to a given issue under `control`.
// `node` is in the answer only when the row of that node decided it (it was
// stricter than what the network's row says): the fault is the node's, set apart.
export function resolveIssuePolicy(control, issue, opts = {}) {
  const c = control || emptyControl();
  const policy = c.policy || defaultPolicy();
  const { key, chain, limits = [], inherits = true } = policyChainFor(issue, opts);
  const first = (steps) => {
    for (const step of steps) {
      if (step.kind === 'target' && Object.hasOwn(policy.targets || {}, step.key)) {
        const set = policy.targets[step.key];
        return { configured: step.atStrictest && STRICT[set] < STRICT[step.atStrictest] ? step.atStrictest : set, source: step.key, ...(step.node ? { node: step.node } : {}) };
      }
      if (step.kind === 'default' && Object.hasOwn(policy.defaults || {}, step.key)) return { configured: policy.defaults[step.key], source: `default:${step.key}` };
    }
    return null;
  };
  let found = first(chain) || { configured: 'observe', source: 'default' };
  if (!inherits && found.configured === 'repair' && found.source !== key) found = { configured: 'observe', source: `${found.source} (repair is not inherited here)` };
  for (const limit of limits) {
    const stricter = first(limit);
    if (stricter && STRICT[stricter.configured] < STRICT[found.configured]) found = stricter;
  }
  const { configured, source } = found;
  const effective = configured === 'mute' ? 'mute' : configured === 'repair' && c.dispatch === 'on' ? 'repair' : 'observe';
  return { key, configured, effective, fixing: effective === 'repair' ? 'on' : 'off', source, ...(found.node ? { node: found.node } : {}) };
}
