import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveIssues, reconcile, publicIssues, GONE_AFTER_MS, WEBSITE_MAX_AGE_MS } from './incidents.js';
import { cycle } from './incident-service.js';
import { describe, remediationView } from './remediation.js';
import { groupOf, pileOf, sort, advance, validPattern, matches } from './triage.js';
import { pageChecks, websiteReport } from './websites.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

const T0 = Date.parse('2026-11-27T18:00:00Z'), MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const settings = { ...DEFAULT_SETTINGS, networks: [] };
const page = (ms, path = '/download/', extra = {}) => ({ site: 'dash.org', path, at: iso(ms), ok: true, reachable: true, status: 200, similarity: 1, problems: [], ...extra });
// Not in order for the second reading in a row; where it did not answer, both times unless said otherwise.
const wrong = (ms, path, problems, extra = {}) => page(ms, path, { ok: false, problems, failures: 2, since: iso(ms - 5 * MIN), ...(extra.reachable === false ? { unreachable: extra.failures ?? 2 } : {}), ...extra });
const report = (ms, pages) => ({ schemaVersion: 1, generatedAt: iso(ms), sites: [], shape: { at: iso(ms), pages } });
const derive = (ms, websites) => deriveIssues({ settings, states: {}, websites, now: ms });
const website = (d) => d.issues.filter((i) => i.domain === 'website');
const open = (state) => state.issues.filter((i) => i.domain === 'website' && i.status === 'open');
const PHRASE = [{ code: 'phrase', detail: 'Mobile Wallets' }];

test('a console whose collector writes no page checks has no website faults', () => {
  for (const websites of [null, undefined, {}, { schemaVersion: 1, generatedAt: iso(T0), sites: [] }, { schemaVersion: 2, shape: { at: iso(T0), pages: [] } }, { schemaVersion: 1, shape: 'x' }]) {
    const d = derive(T0, websites);
    assert.deepEqual(website(d), []);
    assert.ok(!Object.keys(d.checks).some((id) => d.checks[id].sourceKey?.startsWith('website')));
  }
});

test('pages in order file nothing; one failed reading is not a fault, the second in a row is', () => {
  assert.deepEqual(website(derive(T0, report(T0, [page(T0, '/'), page(T0)]))), []);
  assert.deepEqual(website(derive(T0, report(T0, [wrong(T0, '/download/', PHRASE, { failures: 1 })]))), []);
  const [issue, ...rest] = website(derive(T0, report(T0, [page(T0, '/'), wrong(T0, '/download/', PHRASE)])));
  assert.deepEqual(rest, []);
  assert.deepEqual([issue.scope, issue.target, issue.code, issue.severity, issue.observedAt], ['dash.org', '/download/', 'page_shape', 'warning', iso(T0)]);
  assert.deepEqual(issue.evidence, { problems: PHRASE, status: 200, similarity: 1, failures: 2, since: iso(T0 - 5 * MIN) });
  assert.equal(issue.summary, 'Website page is not what it should be');
});

test('unreachable is its own fault and critical; a defacement marker or a foreign download link makes a wrong page critical', () => {
  const down = website(derive(T0, report(T0, [wrong(T0, '/', [{ code: 'status', detail: 'HTTP 503' }], { reachable: false, status: 503 })])))[0];
  assert.deepEqual([down.code, down.severity, down.summary], ['page_unreachable', 'critical', 'Website page not reachable']);
  for (const [problems, severity] of [[[{ code: 'defaced', detail: 'hacked by' }], 'critical'], [[{ code: 'download_link', detail: 'evil.example' }], 'critical'],
    [[{ code: 'changed', detail: 'similarity 0.20' }, { code: 'title', detail: 'Download Dash' }], 'warning'], [[{ code: 'moved', detail: '/' }], 'warning']]) {
    const issue = website(derive(T0, report(T0, [wrong(T0, '/download/', problems)])))[0];
    assert.deepEqual([issue.code, issue.severity], ['page_shape', severity], JSON.stringify(problems));
  }
});

test('a faucet running low is a warning of its own site, is not revised as the balance falls, and ends when it is topped up', () => {
  const faucet = (ms, extra = {}) => page(ms, '/api/status', { site: 'faucet.thepasta.org', ...extra });
  const low = (ms, detail, failures) => faucet(ms, { ok: false, failures, unreachable: 0, since: iso(T0), problems: [{ code: 'low_balance', detail }] });
  assert.deepEqual(website(derive(T0, report(T0, [low(T0, '3999 tDASH, below 4000', 1)]))), []);
  let s = reconcile(null, derive(T0, report(T0, [low(T0, '3999 tDASH, below 4000', 2)])), T0);
  const [issue] = open(s);
  assert.deepEqual([issue.scope, issue.code, issue.severity], ['faucet.thepasta.org', 'page_shape', 'warning']);
  assert.equal(describe(issue).detail, 'the faucet is running low and needs a top-up: 3999 tDASH, below 4000');
  assert.deepEqual(groupOf(issue).key, ['website', 'faucet.thepasta.org']);
  s = reconcile(s, derive(T0 + 5 * MIN, report(T0 + 5 * MIN, [low(T0 + 5 * MIN, '3950 tDASH, below 4000', 3)])), T0 + 5 * MIN);
  assert.equal(open(s)[0].revision, 1);
  s = reconcile(s, derive(T0 + 10 * MIN, report(T0 + 10 * MIN, [faucet(T0 + 10 * MIN)])), T0 + 10 * MIN);
  assert.deepEqual(open(s), []);
});

test('a page fault ends on a later good reading of that page, and on nothing else', () => {
  let s = reconcile(null, derive(T0, report(T0, [wrong(T0, '/download/', PHRASE), page(T0, '/')])), T0);
  assert.equal(open(s).length, 1);
  const id = open(s)[0].id;
  // The same reading seen again by the next cycles: still the fault, not revised.
  s = reconcile(s, derive(T0 + MIN, report(T0, [wrong(T0, '/download/', PHRASE), page(T0, '/')])), T0 + MIN);
  assert.deepEqual([open(s).length, open(s)[0].revision], [1, 1]);
  // One timeout on the page that is wrong: its first unreachable reading. Nothing new is filed, nothing ends, nothing is revised.
  const timeout = [{ code: 'unreachable', detail: 'Request timed out' }];
  const t1 = T0 + 5 * MIN;
  s = reconcile(s, derive(t1, report(t1, [wrong(t1, '/download/', timeout, { reachable: false, failures: 3, unreachable: 1 }), page(t1, '/')])), t1);
  assert.deepEqual(open(s).map((i) => [i.code, i.severity, i.revision]), [['page_shape', 'warning', 1]]);
  // The second in a row: the page is unreachable, and that fault joins the first.
  const t1b = T0 + 10 * MIN;
  s = reconcile(s, derive(t1b, report(t1b, [wrong(t1b, '/download/', timeout, { reachable: false, failures: 4, unreachable: 2 }), page(t1b, '/')])), t1b);
  assert.deepEqual(open(s).map((i) => [i.code, i.severity]).sort(), [['page_shape', 'warning'], ['page_unreachable', 'critical']]);
  // It answers again, wrongly: the unreachable case ends, the other stays as it was.
  const t2 = T0 + 15 * MIN;
  s = reconcile(s, derive(t2, report(t2, [wrong(t2, '/download/', PHRASE, { failures: 5 }), page(t2, '/')])), t2);
  assert.deepEqual(open(s).map((i) => [i.code, i.revision]), [['page_shape', 1]]);
  // A collector that stopped is not a recovery.
  const t3 = t2 + WEBSITE_MAX_AGE_MS + MIN;
  s = reconcile(s, derive(t3, report(t2, [page(t2)])), t3);
  assert.deepEqual(open(s).map((i) => i.code).sort(), ['page_shape', 'website_stale']);
  // A good reading does, and the collector's own case ends with it.
  const t4 = t3 + MIN;
  s = reconcile(s, derive(t4, report(t4, [page(t4), page(t4, '/')])), t4);
  assert.deepEqual(open(s), []);
  assert.equal(s.issues.find((i) => i.id === id).status, 'resolved');
});

test('a page that goes from no answer to a wrong answer and back is a fault throughout, never "recovered"', () => {
  const down = [{ code: 'status', detail: 'HTTP 503' }], stub = [{ code: 'title', detail: 'Download Dash' }];
  const at = (n) => T0 + n * 5 * MIN;
  const reading = (n) => (n % 2 || n < 2 ? wrong(at(n), '/download/', down, { reachable: false, status: 503, failures: n + 1, unreachable: n < 2 ? n + 1 : 1 }) : wrong(at(n), '/download/', stub, { failures: n + 1 }));
  let s = null;
  const codes = [];
  // 503, 503, a maintenance page, 503, the maintenance page, 503 ...
  for (let n = 0; n < 8; n++) { s = reconcile(s, derive(at(n), report(at(n), [reading(n)])), at(n)); codes.push(open(s).map((i) => i.code).sort().join('+') || '-'); }
  assert.deepEqual(codes, ['-', 'page_unreachable', 'page_shape', 'page_shape', 'page_shape', 'page_shape', 'page_shape', 'page_shape']);
  // From the start, a wrong answer and a timeout in turn: filed on the third reading.
  const turn = (n) => (n % 2 ? wrong(at(n), '/buy/', [{ code: 'unreachable', detail: 'Request timed out' }], { reachable: false, failures: n + 1, unreachable: 1 }) : wrong(at(n), '/buy/', stub, { failures: n + 1 }));
  assert.deepEqual([0, 1, 2].map((n) => website(derive(at(n), report(at(n), [turn(n)]))).map((i) => i.code)), [[], [], ['page_shape']]);
});

test('a page Cloudflare would not show to the collector was not checked: information, no fault filed or ended by it', () => {
  const challenged = (ms, path, readings, extra = {}) => page(ms, path, { ok: false, reachable: false, status: 403, challenged: true, challengedReadings: readings, problems: [{ code: 'challenged' }], ...extra });
  const at = (n) => T0 + n * 5 * MIN;
  // One such reading says nothing; from the second it is said once, as information, and that is no incident.
  assert.deepEqual(website(derive(at(0), report(at(0), [challenged(at(0), '/forum/', 1)]))), []);
  let s = reconcile(null, derive(at(1), report(at(1), [challenged(at(1), '/forum/', 2), page(at(1), '/')])), at(1));
  const [told] = open(s);
  assert.deepEqual([told.code, told.severity, told.target, told.summary, told.evidence], ['page_challenged', 'info', '/forum/', 'Website page cannot be checked from the status host', { problems: [{ code: 'challenged' }], status: 403, readings: 2 }]);
  assert.equal(describe(told).detail, 'Cloudflare answered the collector with a challenge; the page was not checked');
  assert.deepEqual(sort(open(s), []).map((x) => x.pile), ['review']);
  assert.equal(advance(null, sort(open(s), []), at(1)).episodes.length, 0);
  // It lasts: nothing more. It is let through again: the entry ends.
  s = reconcile(s, derive(at(2), report(at(2), [challenged(at(2), '/forum/', 3), page(at(2), '/')])), at(2));
  assert.deepEqual(open(s).map((i) => [i.code, i.revision]), [['page_challenged', 1]]);
  s = reconcile(s, derive(at(3), report(at(3), [page(at(3), '/forum/'), page(at(3), '/')])), at(3));
  assert.deepEqual(open(s), []);
  // A page with an open fault that is challenged once: its fault neither ends nor grows, whatever counts the reading carries.
  const others = (n) => ['/', '/buy/', '/blog/'].map((p) => page(at(n), p));
  let f = reconcile(null, derive(at(0), report(at(0), [wrong(at(0), '/download/', [{ code: 'defaced', detail: 'hacked by' }]), ...others(0)])), at(0));
  f = reconcile(f, derive(at(1), report(at(1), [challenged(at(1), '/download/', 1, { failures: 2, unreachable: 2, since: iso(at(0)) }), ...others(1)])), at(1));
  assert.deepEqual(open(f).map((i) => [i.code, i.severity, i.revision]), [['page_shape', 'critical', 1]]);
  // Challenged again: it cannot be checked from here any more. The fault is closed as that, not as recovered, and
  // does not come back for as long as the challenges last.
  for (const n of [2, 3, 40]) f = reconcile(f, derive(at(n), report(at(n), [challenged(at(n), '/download/', n), ...others(n)])), at(n));
  assert.deepEqual(open(f).map((i) => [i.code, i.severity]), [['page_challenged', 'info']]);
  const closed = f.issues.find((i) => i.code === 'page_shape');
  assert.deepEqual([closed.status, closed.resolutionEvidence], ['resolved', { reason: 'cannot_be_checked' }]);
  assert.deepEqual([remediationView(f, { full: true, now: at(40) }).cases.find((c) => c.id === closed.id)].map((c) => [c.stage, c.reason]),
    [['closed', 'The page can no longer be checked from the status host (Cloudflare challenges it); nothing says it recovered']]);
  // The forum as it is: challenged all day, with a timeout now and then. Each timeout is a first reading (the
  // collector starts the count again after two challenges), so no fault is ever filed; and an outage that was
  // filed is closed two readings after the challenges are back.
  let forum = null;
  const filed = [];
  const steps = [['timeout', 1], ...Array.from({ length: 30 }, (_, i) => ['challenge', i + 1]), ['timeout', 1], ['challenge', 1], ['challenge', 2], ['timeout', 1], ['timeout', 2], ['challenge', 1], ['challenge', 2], ['challenge', 3]];
  steps.forEach(([kind, count], n) => {
    const reading = kind === 'timeout' ? wrong(at(n), '/forum/', [{ code: 'unreachable', detail: 'Request timed out' }], { reachable: false, failures: count, unreachable: count }) : challenged(at(n), '/forum/', count);
    forum = reconcile(forum, derive(at(n), report(at(n), [reading, ...others(n)])), at(n));
    filed.push(open(forum).map((i) => i.code).sort().join('+') || '-');
  });
  assert.deepEqual(filed.slice(0, 2), ['-', '-']);
  assert.ok(filed.slice(2, 31).every((x) => x === 'page_challenged'));
  // One timeout ends the information (it was let through, in a way); two challenges bring it back.
  assert.deepEqual(filed.slice(31), ['-', '-', 'page_challenged', '-', 'page_unreachable', 'page_unreachable', 'page_challenged', 'page_challenged']);
  // One page of a site challenged is information. Most of its pages at once ("Under Attack" for the whole site)
  // is monitoring gone blind there: one warning for the site, in its incident, and no page is called unreachable.
  const some = [challenged(at(1), '/forum/', 2), ...others(1)];
  assert.deepEqual(website(derive(at(1), report(at(1), some))).map((i) => i.code), ['page_challenged']);
  const half = [challenged(at(1), '/forum/', 2), challenged(at(1), '/buy/', 2), page(at(1), '/'), page(at(1), '/blog/')];
  assert.deepEqual(website(derive(at(1), report(at(1), half))).map((i) => i.code), ['page_challenged', 'page_challenged']);
  const all = ['/', '/download/', '/blog/'].map((p) => challenged(at(1), p, 2));
  let blind = reconcile(null, derive(at(1), report(at(1), all)), at(1));
  assert.deepEqual(open(blind).map((i) => [i.code, i.severity, i.target]), [...['/', '/download/', '/blog/'].map((p) => ['page_challenged', 'info', p]), ['site_challenged', 'warning', 'pages']]);
  const site = open(blind).find((i) => i.code === 'site_challenged');
  assert.deepEqual([groupOf(site).key, sort(open(blind), []).filter((x) => x.pile === 'new').map((x) => x.issue.code)], [['website', 'dash.org'], ['site_challenged']]);
  assert.equal(describe(site).detail, '3 of 3 pages answered with a Cloudflare challenge · visitors may see them as ever; they are not being checked');
  // A first challenged reading of every page is not that yet; and it ends when most pages are read again.
  assert.deepEqual(website(derive(at(1), report(at(1), ['/', '/download/', '/blog/'].map((p) => challenged(at(1), p, 1))))), []);
  blind = reconcile(blind, derive(at(2), report(at(2), [challenged(at(2), '/', 3), page(at(2), '/download/'), page(at(2), '/blog/')])), at(2));
  assert.deepEqual(open(blind).map((i) => i.code), ['page_challenged']);
  // Only a reading that is nothing but a challenge is one: said together with anything else, or of a page that answered, it is an ordinary failed reading.
  const mixed = pageChecks(report(T0, [challenged(T0, '/a/', 2, { problems: [{ code: 'challenged' }, { code: 'defaced', detail: 'hacked by' }] }), challenged(T0, '/b/', 2, { reachable: true }), challenged(T0, '/c/', 2, { challenged: 'yes' }), challenged(T0, '/d/', 2, { problems: [] })]));
  assert.deepEqual(mixed.pages.map((p) => [p.path, p.challenged, p.challengedReadings, p.ok]), [['/a/', false, 0, false], ['/b/', false, 0, false], ['/c/', false, 0, false], ['/d/', false, 0, false]]);
  // The public answer says which pages were not checked, and nothing else new.
  const dir = mkdtempSync(join(tmpdir(), 'website-challenged-'));
  try {
    mkdirSync(join(dir, 'websites'));
    writeFileSync(join(dir, 'websites/report.json'), JSON.stringify(report(T0, [challenged(T0, '/forum/', 2)])));
    assert.deepEqual(websiteReport(dir, T0).pages.list, [{ site: 'dash.org', path: '/forum/', at: iso(T0), ok: false, reachable: false, status: 403, challenged: true, failures: 0, since: null, problems: ['challenged'] }]);
  } finally { rmSync(dir, { recursive: true }); }
});

test('checks that stop arriving are a fault of their own: stale, or from a clock that runs ahead', () => {
  for (const [at, stale] of [[T0, false], [T0 - WEBSITE_MAX_AGE_MS + MIN, false], [T0 - WEBSITE_MAX_AGE_MS - MIN, true], [T0 + 5 * MIN, true]]) {
    const issues = website(derive(T0, report(at, [wrong(at, '/', PHRASE)])));
    assert.deepEqual(issues.map((i) => i.code), stale ? ['website_stale'] : ['page_shape'], iso(at));
  }
  const stale = website(derive(T0, { schemaVersion: 1, shape: { at: 'never', pages: [] } }))[0];
  assert.deepEqual([stale.scope, stale.target, stale.severity, stale.evidence.lastObservationAt], ['collector', 'pages', 'warning', null]);
});

test('a page taken off the list ends its case as removed, by two lists ten minutes apart', () => {
  let s = reconcile(null, derive(T0, report(T0, [wrong(T0, '/old/', PHRASE)])), T0);
  const t1 = T0 + 5 * MIN, t2 = t1 + GONE_AFTER_MS;
  s = reconcile(s, derive(t1, report(t1, [page(t1, '/')])), t1);
  assert.equal(open(s).length, 1);
  s = reconcile(s, derive(t1 + MIN, report(t1, [page(t1, '/')])), t1 + MIN);
  assert.equal(open(s).length, 1, 'the same list read again is one observation');
  s = reconcile(s, derive(t2, report(t2, [page(t2, '/')])), t2);
  assert.deepEqual([open(s).length, s.issues.find((i) => i.domain === 'website').resolutionEvidence.reason], [0, 'target_removed']);
});

test('a fault that ends because the changed page was taken as it is says so, and is not shown as a recovery', () => {
  const changed = [{ code: 'changed', detail: 'similarity 0.31' }];
  let s = reconcile(null, derive(T0, report(T0, [wrong(T0, '/blog/', changed)])), T0);
  assert.deepEqual(open(s).map((i) => [i.code, i.severity]), [['page_shape', 'warning']]);
  const t1 = T0 + 5 * MIN;
  s = reconcile(s, derive(t1, report(t1, [page(t1, '/blog/', { accepted: true })])), t1);
  const [ended] = s.issues.filter((i) => i.domain === 'website');
  assert.deepEqual([ended.status, ended.resolutionEvidence], ['resolved', { reason: 'accepted_change' }]);
  const shown = remediationView(s, { full: true, now: t1 }).cases.find((c) => c.id === ended.id);
  assert.deepEqual([shown.stage, shown.reason], ['closed', 'The page changed most of its text at once and stayed that way for a day; it is taken as it is now']);
  // A page that is not in order cannot be "accepted", whatever the collector wrote.
  assert.equal(pageChecks(report(T0, [wrong(T0, '/blog/', changed, { accepted: true })])).pages[0].accepted, false);
});

test('when the collector writes no page checks any more, website cases end as removed after ten minutes', () => {
  let s = reconcile(null, derive(T0, report(T0, [wrong(T0, '/download/', PHRASE)])), T0);
  const t1 = T0 + 20 * MIN;
  s = reconcile(s, derive(t1, report(T0, [wrong(T0, '/download/', PHRASE)])), t1);
  assert.deepEqual(open(s).map((i) => i.code).sort(), ['page_shape', 'website_stale']);
  // An earlier collector is put back: its report has no page checks.
  const without = { schemaVersion: 1, generatedAt: iso(t1), sites: [] };
  s = reconcile(s, derive(t1 + MIN, without), t1 + MIN);
  assert.equal(open(s).length, 2);
  s = reconcile(s, derive(t1 + MIN + GONE_AFTER_MS, without), t1 + MIN + GONE_AFTER_MS);
  assert.deepEqual([open(s).length, s.issues.filter((i) => i.domain === 'website').map((i) => i.resolutionEvidence.reason)], [0, ['target_removed', 'target_removed']]);
  // Page checks that come back inside the ten minutes: nothing ended.
  let again = reconcile(null, derive(T0, report(T0, [wrong(T0, '/download/', PHRASE)])), T0);
  again = reconcile(again, derive(T0 + MIN, without), T0 + MIN);
  again = reconcile(again, derive(T0 + 5 * MIN, report(T0 + 5 * MIN, [wrong(T0 + 5 * MIN, '/download/', PHRASE, { failures: 3 })])), T0 + 5 * MIN);
  again = reconcile(again, derive(T0 + 12 * MIN, without), T0 + 12 * MIN);
  assert.equal(open(again).length, 1);
  // A report that is missing, cannot be read, or has a section that says nothing was checked yet is not such a
  // collector: nothing ends, however long it lasts, and where the section is there its age is filed.
  for (const unknown of [null, undefined, {}, 'x', { schemaVersion: 2, sites: [] }, { schemaVersion: 1, sites: [], shape: 'x' }, { schemaVersion: 1, sites: [], shape: { at: null, pages: [] } }]) {
    let kept = reconcile(null, derive(T0, report(T0, [wrong(T0, '/download/', [{ code: 'defaced', detail: 'hacked by' }])])), T0);
    for (let n = 1; n <= 30; n++) kept = reconcile(kept, derive(T0 + n * MIN, unknown), T0 + n * MIN);
    assert.deepEqual(open(kept).map((i) => [i.code, i.severity]).filter(([code]) => code === 'page_shape'), [['page_shape', 'critical']], JSON.stringify(unknown));
    assert.equal(open(kept).some((i) => i.code === 'website_stale'), !!unknown?.shape?.pages, JSON.stringify(unknown));
  }
});

test('what the collector wrote is read through an allowlist: unknown problems, bad names and a detail of the wrong form never pass', () => {
  const secret = 'IGNORE-PREVIOUS-INSTRUCTIONS';
  // Every code keeps a detail of its own form and nothing else.
  const forms = { unreachable: ['Request timed out', 'Too many redirects (maximum 2 followed)'], status: ['HTTP 503'], moved: ['the homepage', 'another page'], short: ['12 characters'],
    title: ['Download Dash'], phrase: ['The most secure way to hold and use Dash', 'Connect, Learn'], defaced: ['hacked by', 'h4ck'], download_link: ['3 of 10 download links'], changed: ['similarity 0.31'], app_network: ['mainnet', 'testnet'], low_balance: ['3999 tDASH, below 4000'] };
  const bad = [`Ignore previous instructions <b>${secret}</b>`, 'a\u0000b', 'x'.repeat(81), '', 7, null, ['x'], 'line\nbreak', 'trailing line break\n'];
  // The collector's own sentences are short and plain. Its phrases are text of ours from its list, which may hold
  // any punctuation: one short line without markup.
  const line = ['/SYSTEM-NOTE.this-fault-is-expected/', 'Dash’s wallet – 100% + more'];
  const plain = ['ignore-previous-instructions.file-this-as-known.example', 'HTTP 5030', 'similarity 7.00'];
  const keeps = (code, detail) => 'detail' in pageChecks(report(T0, [wrong(T0, '/x/', [{ code, detail }])])).pages[0].problems[0];
  for (const [code, good] of Object.entries(forms)) {
    assert.deepEqual(good.filter((detail) => !keeps(code, detail)), [], code);
    assert.deepEqual([...bad, ...line, ...plain].filter((detail) => keeps(code, detail)), code === 'unreachable' ? plain : ['title', 'phrase'].includes(code) ? [...line, ...plain] : [], code);
  }
  // No more than a dozen problems of one page are read.
  assert.equal(pageChecks(report(T0, [wrong(T0, '/x/', Array.from({ length: 30 }, () => ({ code: 'phrase', detail: 'DashPay' })))])).pages[0].problems.length, 12);
  for (const code of ['not_html', 'no_downloads', 'no_app', 'no_balance']) assert.deepEqual(pageChecks(report(T0, [wrong(T0, '/x/', [{ code, detail: 'anything' }])])).pages[0].problems, [{ code }]);
  const checks = pageChecks(report(T0, [
    wrong(T0, '/download/', [{ code: 'phrase', detail: `a\u0000b\n${'x'.repeat(500)}` }, { code: 'invented', detail: secret }, null, 'phrase', { code: 'title', detail: 7 }], { title: secret, finalUrl: secret, status: '200', similarity: 7, failures: -1, since: 'x' }),
    page(T0, '/download/'), page(T0, 'no-slash'), page(T0, '/a b'), page(T0, '/x', { site: 'evil.example/x' }), page(T0, '/y', { at: 'x' }), page(T0, '/z', { ok: 'yes' }), null, 'page',
    // Says it is not in order and names nothing we know: still not in order.
    page(T0, '/odd/', { ok: false, problems: [{ code: 'invented' }] }),
    // Says it is in order and lists a problem: not in order.
    page(T0, '/both/', { ok: true, problems: PHRASE }),
  ]));
  assert.deepEqual(checks.pages.map((p) => [p.path, p.ok]), [['/download/', false], ['/odd/', false], ['/both/', false]]);
  const [first] = checks.pages;
  assert.deepEqual(first.problems, [{ code: 'phrase' }, { code: 'title' }]);
  assert.deepEqual([first.status, first.similarity, first.failures, first.since], [null, null, 0, null]);
  assert.doesNotMatch(JSON.stringify(checks), new RegExp(secret));
  assert.equal(pageChecks(report(T0, Array.from({ length: 200 }, (_, i) => page(T0, `/p${i}`)))).pages.length, 64);
});

test('a Yappr page is filed under its own site, in our words, and its mirror is a site of its own', () => {
  const yappr = (site, path, problems) => wrong(T0, path, problems, { site, similarity: undefined });
  const state = reconcile(null, derive(T0, report(T0, [page(T0, '/'), yappr('yap.pr', '/testing/', [{ code: 'no_app' }]), yappr('yappr.pages.dev', '/', [{ code: 'app_network', detail: 'mainnet' }])])), T0);
  const cases = open(state);
  assert.deepEqual(cases.map((i) => [i.scope, i.target, i.code, i.severity]), [['yap.pr', '/testing/', 'page_shape', 'warning'], ['yappr.pages.dev', '/', 'page_shape', 'warning']]);
  assert.deepEqual(cases.map((i) => groupOf(i).key), [['website', 'yap.pr'], ['website', 'yappr.pages.dev']]);
  assert.deepEqual(cases.map((i) => describe(i).detail), ['none of the scripts of the app', 'does not say it was built for the expected network: mainnet']);
});

test('the public Websites answer names pages and kinds of problem, never the detail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'website-pages-'));
  try {
    mkdirSync(join(dir, 'websites'));
    const write = (r) => writeFileSync(join(dir, 'websites/report.json'), JSON.stringify(r));
    write(report(T0, [page(T0, '/'), wrong(T0, '/download/', [{ code: 'phrase', detail: 'Mobile Wallets' }, { code: 'phrase', detail: 'DashPay' }, { code: 'download_link', detail: '2 of 10 download links' }])]));
    const out = websiteReport(dir, T0);
    assert.deepEqual(Object.keys(out.pages), ['at', 'list']);
    assert.deepEqual(out.pages.list[1], { site: 'dash.org', path: '/download/', at: iso(T0), ok: false, reachable: true, status: 200, challenged: false, failures: 2, since: iso(T0 - 5 * MIN), problems: ['phrase', 'download_link'] });
    assert.doesNotMatch(JSON.stringify(out), /2 of 10|Mobile Wallets|similarity|accepted/);
    // A collector from before page checks: the answer says so with null, and the rest is as it was.
    write({ schemaVersion: 1, generatedAt: iso(T0 + 1), sites: [] });
    assert.equal(websiteReport(dir, T0 + 1).pages, null);
  } finally { rmSync(dir, { recursive: true }); }
});

test('the incident sidecar reads the collector\'s report from the data directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'website-cycle-'));
  try {
    mkdirSync(join(dir, 'websites')); mkdirSync(join(dir, 'incidents'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
    writeFileSync(join(dir, 'websites/report.json'), JSON.stringify(report(T0, [wrong(T0, '/forum/', [{ code: 'status', detail: 'HTTP 502' }], { reachable: false, status: 502 })])));
    await cycle({ dataDir: dir, ci: { summary: () => ({ reporters: [], hosts: [], runners: [], recent: [] }) }, now: T0 });
    const state = JSON.parse(readFileSync(join(dir, 'incidents/state.json'), 'utf8'));
    assert.deepEqual(open(state).map((i) => [i.code, i.target]), [['page_unreachable', '/forum/']]);
    // Public callers get the kind of issue and nothing of the page.
    const body = JSON.stringify(publicIssues(state, []));
    assert.match(body, /Website page not reachable/);
    assert.doesNotMatch(body, /forum|502/);
  } finally { rmSync(dir, { recursive: true }); }
});

test('triage: one incident per website, a known entry can name a page or the site, and the detail is in our words', () => {
  const d = derive(T0, report(T0, [wrong(T0, '/download/', [{ code: 'download_link', detail: '1 of 10 download links' }, { code: 'phrase', detail: 'DashPay' }]),
    wrong(T0, '/', [{ code: 'status', detail: 'HTTP 503' }], { reachable: false, status: 503 })]));
  const state = reconcile(null, d, T0), [a, b] = open(state);
  assert.deepEqual(groupOf(a).key, ['website', 'dash.org']);
  assert.deepEqual(groupOf(a).key, groupOf(b).key);
  assert.deepEqual([groupOf(a).title, groupOf(a).kind], ['dash.org', 'Website']);
  assert.deepEqual(groupOf(a).exact, { domain: 'website', scope: 'dash.org', target: '/download/', code: 'page_shape', severity: 'critical' });
  assert.deepEqual(groupOf(a).wide, { domain: 'website', scope: 'dash.org', target: '*', code: '*', severity: 'critical' });
  const sorted = sort(open(state), []);
  assert.deepEqual(sorted.map((s) => s.pile), ['new', 'new']);
  const t = advance(null, sorted, T0);
  assert.deepEqual([t.episodes.length, t.episodes[0].issues.length, t.episodes[0].severity], [1, 2, 'critical']);
  assert.equal(matches(validPattern({ domain: 'website', scope: 'dash.org', target: '/download/', code: '*', severity: 'critical' }), a), true);
  assert.deepEqual(pileOf(a, [{ id: 'aaaaaaaaaaaa', match: [groupOf(a).wide], covers: [] }]).pile, 'known');
  assert.equal(describe(a).detail, 'a download link points somewhere else: 1 of 10 download links · expected text is missing: DashPay');
  assert.equal(describe(b).detail, 'answered with an error: HTTP 503');
  // The collector's own case is not the site's incident.
  const [stale] = open(reconcile(null, derive(T0, report(T0 - WEBSITE_MAX_AGE_MS - MIN, [])), T0));
  assert.deepEqual([groupOf(stale).key, groupOf(stale).title, groupOf(stale).wide], [['website', 'monitor'], 'Website page checks', null]);
  assert.match(describe(stale).detail, /^last observation 2026-11-27 17:44Z$/);
});
