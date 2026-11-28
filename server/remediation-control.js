// The administrator's remediation switch and per-target policy. The web process
// writes this file and triage reads it: `dispatch` is the master repair switch
// (`on` or `off`, default `off`), and `policy` controls each network, CI host,
// CI queue/job repo, AWS class, website or release task individually:
//
//   mute     do not open an incident, wake the worker, or announce in Slack
//   observe  open and diagnose read-only (no live changes)
//   repair   open, diagnose and repair when the master switch is also ON
//
// `seq` counts the changes. `clearSeq` belonged to the retired receiver's queue
// and is carried as it is so the previous release can still read the file on a
// rollback. When `policy` is absent or all defaults are `observe` with no
// target overrides, the file keeps its exact v1 shape.
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';

export const MODES = Object.freeze(['mute', 'observe', 'repair']);
export const DEFAULT_KEYS = Object.freeze(['network', 'devnet', 'ci', 'aws', 'website', 'maintenance']);
export const MAX_TARGETS = 200;

const path = (dataDir) => join(dataDir, 'remediation-control.json');
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, size) => (typeof v === 'string' ? v.slice(0, size) : null);
const time = (v) => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const AWS_EXACT = new Set(['aws:alarm', 'aws:health', 'aws:idle', 'aws:monitor']);
const WEBSITE_EXACT = new Set(['website:pages', 'website:monitor']);
const MAINT_EXACT = new Set(['maintenance:platform', 'maintenance:core', 'maintenance:tenderdash']);
const CI_EXACT = new Set(['ci:host', 'ci:queue', 'ci:job']);

const validRepo = (v) => REPO.test(v) && !v.split('/').some((p) => p === '.' || p === '..');
const validAlarm = (v) => v.length >= 1 && v.length <= 128 && !v.includes('*') && ![...v].some((ch) => ch.charCodeAt(0) < 32);

export function defaultPolicy() {
  return {
    defaults: { network: 'observe', devnet: 'observe', ci: 'observe', aws: 'observe', website: 'observe', maintenance: 'observe' },
    targets: {},
  };
}

export function validTargetKey(key) {
  if (typeof key !== 'string' || key.length < 3 || key.length > 220) return false;
  if (CI_EXACT.has(key) || AWS_EXACT.has(key) || WEBSITE_EXACT.has(key) || MAINT_EXACT.has(key)) return true;
  if (key.startsWith('network:')) return IDENT.test(key.slice('network:'.length));
  if (key.startsWith('ci:host:')) return IDENT.test(key.slice('ci:host:'.length));
  if (key.startsWith('ci:queue:')) return validRepo(key.slice('ci:queue:'.length));
  if (key.startsWith('ci:job:')) return validRepo(key.slice('ci:job:'.length));
  if (key.startsWith('aws:alarm:')) return validAlarm(key.slice('aws:alarm:'.length));
  if (key.startsWith('website:')) return HOST.test(key.slice('website:'.length));
  return false;
}

export function validPolicy(input) {
  if (!object(input)) throw new Error('policy must be an object');
  const unknownTop = Object.keys(input).find((k) => !['defaults', 'targets'].includes(k));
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
      if (!MODES.includes(v)) throw new Error(`policy target ${k} must be one of ${MODES.join(', ')}`);
      targets[k] = v;
    }
  }
  return { defaults, targets };
}

export function hasCustomPolicy(policy) {
  if (!policy) return false;
  return DEFAULT_KEYS.some((k) => policy.defaults?.[k] && policy.defaults[k] !== 'observe') || Object.keys(policy.targets || {}).length > 0;
}

function emptyControl() {
  return { schemaVersion: 1, seq: 0, dispatch: 'off', clearSeq: 0, policy: defaultPolicy() };
}

export function loadControl(dataDir) {
  const c = readJSON(path(dataDir));
  // A missing or malformed file means OFF and default observe-only policy, never an implicit ON or repair.
  if (!c || !count(c.seq) || !count(c.clearSeq) || c.clearSeq > c.seq || !['on', 'off'].includes(c.dispatch)) return emptyControl();
  let policy;
  if (c.policy === undefined) {
    policy = defaultPolicy();
  } else {
    try { policy = validPolicy(c.policy); } catch { return emptyControl(); }
  }
  return {
    schemaVersion: 1, seq: c.seq, dispatch: c.dispatch, clearSeq: c.clearSeq,
    updatedAt: time(c.updatedAt), updatedBy: text(c.updatedBy, 39), policy,
  };
}

function persist(dataDir, next) {
  const doc = {
    schemaVersion: 1, seq: next.seq, dispatch: next.dispatch, clearSeq: next.clearSeq,
    updatedAt: next.updatedAt, updatedBy: next.updatedBy,
    ...(hasCustomPolicy(next.policy) ? { policy: next.policy } : {}),
  };
  writeAtomic(path(dataDir), JSON.stringify(doc));
  return loadControl(dataDir);
}

export function setDispatch(dataDir, enabled, actor, now = Date.now()) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
  const c = loadControl(dataDir);
  return persist(dataDir, { ...c, seq: c.seq + 1, dispatch: enabled ? 'on' : 'off', updatedAt: new Date(now).toISOString(), updatedBy: text(actor, 39) });
}

// Update the remediation policy (partial merge by default, or full replacement
// when `replace: true`). Setting a target to `null` clears its override so it
// inherits from its parent again.
export function updatePolicy(dataDir, patch, actor, now = Date.now()) {
  if (!object(patch)) throw new Error('a JSON object is needed');
  const unknown = Object.keys(patch).find((k) => !['enabled', 'dispatch', 'defaults', 'targets', 'replace'].includes(k));
  if (unknown) throw new Error(`unknown field ${JSON.stringify(unknown).slice(0, 40)}`);
  const c = loadControl(dataDir);
  let dispatch = c.dispatch;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new Error('enabled must be true or false');
    dispatch = patch.enabled ? 'on' : 'off';
  } else if (patch.dispatch !== undefined) {
    if (!['on', 'off'].includes(patch.dispatch)) throw new Error('dispatch must be on or off');
    dispatch = patch.dispatch;
  }
  const replace = patch.replace === true;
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
  if (patch.targets !== undefined) {
    if (!object(patch.targets)) throw new Error('targets must be an object');
    for (const [k, v] of Object.entries(patch.targets)) {
      if (!validTargetKey(k)) throw new Error(`invalid policy target ${JSON.stringify(k).slice(0, 60)}`);
      if (v === null) { delete nextTargets[k]; continue; }
      if (!MODES.includes(v)) throw new Error(`policy target ${k} must be one of ${MODES.join(', ')}`);
      nextTargets[k] = v;
    }
  }
  const policy = validPolicy({ defaults: nextDefaults, targets: nextTargets });
  return persist(dataDir, { ...c, seq: c.seq + 1, dispatch, policy, updatedAt: new Date(now).toISOString(), updatedBy: text(actor, 39) });
}

// The specificity chain for one monitoring issue, ordered from most specific
// target key to its fallback area default. Every issue that lands in the same
// triage incident shares the same chain.
export function policyChainFor(issue, { devnets = [] } = {}) {
  const domain = str(issue?.domain), scope = str(issue?.scope), target = str(issue?.target), code = str(issue?.code);
  const e = object(issue?.evidence) ? issue.evidence : {};
  const t = (key) => ({ kind: 'target', key });
  const d = (key) => ({ kind: 'default', key });

  if (domain === 'network') {
    const devnetSet = devnets instanceof Set ? devnets : new Set(devnets);
    const isDevnet = devnetSet.has(scope) || scope.startsWith('devnet-');
    const key = scope && validTargetKey(`network:${scope}`) ? `network:${scope}` : null;
    return { key: key || (isDevnet ? 'devnet' : 'network'), chain: [...(key ? [t(key)] : []), d(isDevnet ? 'devnet' : 'network')] };
  }
  if (domain === 'ci') {
    const repoRaw = str(e.repo) || target.split('/').slice(0, 2).join('/');
    const repo = validRepo(repoRaw) ? repoRaw : null;
    if (code === 'queue_wait') {
      const key = repo ? `ci:queue:${repo}` : 'ci:queue';
      return { key, chain: [...(repo ? [t(`ci:queue:${repo}`)] : []), t('ci:queue'), d('ci')] };
    }
    if (code === 'queue_stale') return { key: 'ci:queue', chain: [t('ci:queue'), d('ci')] };
    if (code === 'job_failed') {
      const key = repo ? `ci:job:${repo}` : 'ci:job';
      return { key, chain: [...(repo ? [t(`ci:job:${repo}`)] : []), t('ci:job'), d('ci')] };
    }
    const hostKey = scope && validTargetKey(`ci:host:${scope}`) ? `ci:host:${scope}` : null;
    return { key: hostKey || 'ci:host', chain: [...(hostKey ? [t(hostKey)] : []), t('ci:host'), d('ci')] };
  }
  if (domain === 'aws') {
    if (code === 'aws_alarm') {
      const alarmKey = target && validTargetKey(`aws:alarm:${target}`) ? `aws:alarm:${target}` : null;
      return { key: alarmKey || 'aws:alarm', chain: [...(alarmKey ? [t(alarmKey)] : []), t('aws:alarm'), d('aws')] };
    }
    if (['idle_volume', 'idle_address'].includes(code)) return { key: 'aws:idle', chain: [t('aws:idle'), d('aws')] };
    if (['aws_stale', 'aws_collection_failed', 'aws_health_missing'].includes(code)) return { key: 'aws:monitor', chain: [t('aws:monitor'), d('aws')] };
    return { key: 'aws:health', chain: [t('aws:health'), d('aws')] };
  }
  if (domain === 'website') {
    if (code === 'website_stale') return { key: 'website:monitor', chain: [t('website:monitor'), d('website')] };
    const siteKey = scope && validTargetKey(`website:${scope}`) ? `website:${scope}` : null;
    return { key: siteKey || 'website:pages', chain: [...(siteKey ? [t(siteKey)] : []), t('website:pages'), d('website')] };
  }
  if (domain === 'maintenance') {
    const map = { platform_release_compatibility: 'maintenance:platform', core_release_compatibility: 'maintenance:core', tenderdash_release_compatibility: 'maintenance:tenderdash' };
    const sub = map[code] || null;
    return { key: sub || 'maintenance', chain: [...(sub ? [t(sub)] : []), d('maintenance')] };
  }
  return { key: domain || 'unknown', chain: [] };
}

// Resolve what mode and repair permission apply to a given issue under `control`.
export function resolveIssuePolicy(control, issue, opts = {}) {
  const c = control || emptyControl();
  const policy = c.policy || defaultPolicy();
  const { key, chain } = policyChainFor(issue, opts);
  let configured = 'observe', source = 'default';
  for (const step of chain) {
    if (step.kind === 'target' && Object.hasOwn(policy.targets || {}, step.key)) {
      configured = policy.targets[step.key];
      source = step.key;
      break;
    }
    if (step.kind === 'default' && Object.hasOwn(policy.defaults || {}, step.key)) {
      configured = policy.defaults[step.key];
      source = `default:${step.key}`;
      break;
    }
  }
  const effective = configured === 'mute' ? 'mute' : configured === 'repair' && c.dispatch === 'on' ? 'repair' : 'observe';
  return { key, configured, effective, fixing: effective === 'repair' ? 'on' : 'off', source };
}
