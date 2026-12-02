// The AWS inventory before sign-in: resource totals and breakdowns only. No resource
// names, ids, addresses, DNS names or tags beyond the Dash network, and no
// list of idle resources (that is for members).
import { reportErrors, reportGroups, reportPeers } from '../shared/egress.js';

// Data transfer out (agent/aws-egress.js), for the AWS page. Everybody gets
// each group's figures and series. What names a machine is for administrators,
// the incident reader and the triage worker (`full`): the instances that send
// the most, and the peers, whose addresses are third parties'. Both answers
// are built field by field (shared/egress.js): nothing rides along.
export const EGRESS_STALE_MS = 2 * 3600_000;
// `blocked`: the addresses on the block list, so that a reader of the full answer sees which peers are dealt with already.
export function egressView(report, { full = false, now = Date.now(), blocked = new Set() } = {}) {
  const at = Number.isFinite(Date.parse(report?.at)) ? new Date(report.at).toISOString() : null, errors = reportErrors(report);
  return {
    public: !full, at, windowEndsAt: Number.isFinite(Date.parse(report?.windowEndsAt)) ? new Date(report.windowEndsAt).toISOString() : null,
    stale: !at || now - Date.parse(at) > EGRESS_STALE_MS || Date.parse(at) > now + 60_000,
    regions: Array.isArray(report?.regions) ? report.regions.length : 0, incomplete: errors.length,
    groups: reportGroups(report, full),
    ...(full ? { errors, peers: reportPeers(report).map((p) => ({ ...p, blocked: blocked.has(p.address) })) } : {}),
  };
}

const add = (map, key, fields) => {
  const e = map.get(key) || { label: key, count: 0, vcpus: 0, memoryGiB: 0 };
  e.count += 1; e.vcpus += fields.vcpus || 0; e.memoryGiB += (fields.memoryMiB || 0) / 1024;
  map.set(key, e);
};
const rows = (map) => [...map.values()].map((e) => ({ ...e, memoryGiB: Math.round(e.memoryGiB) })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

export function publicInventory(inv, { includeCosts = false } = {}) {
  const running = inv.instances.filter((i) => i.state === 'running');
  const byNetwork = new Map(), byRegion = new Map(), byFamily = new Map(), byArch = new Map();
  for (const i of running) {
    add(byNetwork, i.tags?.DashNetwork || i.tags?.['dashnet:network'] || 'other', i);
    add(byRegion, i.region, i);
    add(byFamily, String(i.type || 'unknown').split('.')[0], i);
    add(byArch, i.arch === 'arm64' ? 'arm64 (Graviton)' : i.arch === 'x86_64' ? 'x86_64' : i.arch || 'unknown', i);
  }
  const ebsByType = new Map();
  for (const v of inv.volumes) ebsByType.set(v.type || 'unknown', (ebsByType.get(v.type || 'unknown') || 0) + (v.sizeGiB || 0));
  const lbByType = {};
  for (const l of inv.loadBalancers) lbByType[l.type] = (lbByType[l.type] || 0) + 1;
  const c = includeCosts ? inv.costs : null;
  return {
    public: true, at: inv.at, regions: inv.regions.length,
    regionsInUse: new Set([...inv.instances, ...inv.volumes, ...inv.addresses, ...inv.loadBalancers, ...inv.natGateways].map((x) => x.region)).size,
    instances: { running: running.length, stopped: inv.instances.filter((i) => i.state === 'stopped').length,
      vcpus: running.reduce((a, i) => a + (i.vcpus || 0), 0), memoryGiB: Math.round(running.reduce((a, i) => a + (i.memoryMiB || 0), 0) / 1024) },
    byNetwork: rows(byNetwork), byRegion: rows(byRegion), byFamily: rows(byFamily), byArch: rows(byArch),
    storage: { volumes: inv.volumes.length, ebsGiB: inv.volumes.reduce((a, v) => a + (v.sizeGiB || 0), 0),
      ebsByType: [...ebsByType].map(([label, gib]) => ({ label, gib })).sort((a, b) => b.gib - a.gib),
      snapshotsGiB: inv.snapshots.reduce((a, s) => a + (s.sizeGiB || 0), 0), ecrBytes: inv.ecr.reduce((a, r) => a + (r.bytes || 0), 0),
      ecrImages: inv.ecr.reduce((a, r) => a + (r.images || 0), 0), s3Buckets: inv.s3.length },
    network: { loadBalancers: inv.loadBalancers.length, loadBalancersByType: lbByType, natGateways: inv.natGateways.length, elasticIps: inv.addresses.length, cloudfront: inv.cloudfront.length },
    serverless: { lambda: inv.lambda.length, dynamodb: inv.dynamodb.length },
    ...(includeCosts ? { costs: c ? { at: c.at, month: c.month, currency: c.currency, monthToDate: c.monthToDate, monthEndEstimate: c.monthEndEstimate, lastMonth: c.lastMonth, byService: c.byService, daily: c.daily } : null } : {}),
  };
}
