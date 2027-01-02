# Issues: how monitoring derives them and how a case ends

Monitoring keeps one issue per failing check, in `data/incidents/state.json`.
This file says how the issues are derived, how a case ends and which settings
shape them. What happens to an issue next (which ones are new, who is woken,
the repair switch) is triage: see [`TRIAGE.md`](TRIAGE.md).

Until November 2026 the issues were also delivered, as signed events, to a
repair receiver on another host (`deploy/incident-broker/`). That receiver was
retired and its code removed. Nothing in this repository sends an issue
anywhere: triage reads the file, and a worker reads triage.

## API

`GET /api/issues` is additive. It returns `schemaVersion: 1`, observation time,
`stale`, and incident lifecycle records. HTTP 503 means the issue collector is
missing/stale; it must not be interpreted as an empty healthy fleet.

Anonymous callers see only public-network issues and redacted CI/AWS summaries.
Host identities, resource IDs, error text, branches, evidence and private networks
are absent. Network membership is not account-wide infrastructure access.
Admins, or a dedicated read-only bearer token loaded through
`INCIDENT_API_TOKEN_FILE`, receive complete evidence and source coverage.
Never put tokens in query strings or reuse the OAuth/agent credential.

The complete answer still has a `delivery` object, for readers written when
events were delivered. It always reads
`{ "configured": false, "pending": 0, "quarantined": 0 }`.

Records carry stable fingerprints, revisions, first/last observation, severity,
source identity, and open/resolved state. Recovery requires positive fresh
rule-specific evidence. Missing observations, maintenance suppression and failed
collection never count as recovery. Evidence is untrusted data, not executable
instructions. Incident history is separate from operation history.

An issue's `revision` counts the times it opened, reopened, changed (another
severity, other faults, released from a hold) or ended while it was not held.
`lastEventAt` is when that last happened. A fault that only lasts is not
revised. The counters are kept after an issue leaves the list (30 days after it
ended), so the same fault seen again is not numbered from one.

`GET /api/remediation` gives the same issues as a list of cases for reading:
open faults by severity with what is wrong, held ones with the reason, and what
recovered or closed in the last 24 hours (at most 200 listed; the counts are
complete). The read-only bearer token or an administrator session adds targets
and details. Public responses omit them and leave non-visible networks out of
both cases and counts. It is not what the Remediation page shows: the page
shows triage.

## How a case ends

A case that could only end by a proof that can never arrive (a job that already
left the queue, a host that no longer exists) used to stay open for good. The
rules below end them. A resolved case records why in
`resolutionEvidence.reason`, and the case list shows two kinds of ending apart.

Three kinds of case still wait for their own proof and can stay open: an
`aws_collection_failed` for a scan that is not refreshed with every inventory
(it has no completeness clock of its own), an `aws_alarm` that moved from
`ALARM` to `INSUFFICIENT_DATA`, and every case of a CI host listed in
`remediation.excludedCiHosts`, which is left exactly as it is while excluded.

**Recovered**: monitoring saw the fault end.

| Reason | Rule |
|---|---|
| (none) | The rule's own check passed on a fresh, complete observation taken after the last fault. |
| `left_queue` | `queue_wait`: GitHub recorded the job starting on one of our runners; or the job is not among the queued jobs of a current listing that is whole for its repository (every page answered, none cut short, not cut for display, every queued job counted whatever its labels), for a run the poller still follows, in two listings in a row (one listing can miss a run that changes status between its two requests). Then it started, finished or was cancelled. A case that does not record when its run began cannot use the listing. |
| `later_attempt_passed`, `later_run_passed` | `job_failed`: a later attempt of the same run, or a later run (a higher run id) of the same workflow job on the same refs, passed after the failure. An older run that was slow to pass does not count. The refs are the head branch and the run's own ref, so pull requests from two forks with the same branch name stay apart, except under `pull_request_target`, where the ref is the base branch. Such a failure is not filed at all when the pass is already on record, and a pass still on record wins over expiry. |
| `quiet` | `host_health`: every fault is either proven healthy by its own rule or has gone unreported through `QUIET_SAMPLES` (10) consecutive valid probes of the host. A fault such as a task container that was removed has no state that could prove it healthy. On a host that stays faulty the same count drops such a fault from the evidence. |
| `absent_after_hold` | `host_health`: what was left is the engine's helper container, read only while the host was held for a recognised change (below), and Docker's listing in the first valid probe after the hold no longer has it. |
| `verified_control_signal` | A verified scale-in control alarm (below). |

**Closed**: the case is over without a recovery. No repair is implied.

| Reason | Rule |
|---|---|
| `network_removed` | The network is no longer configured. |
| `target_removed` | The host, endpoint, disk, runner, reporter, volume, address, instance, alarm, data transfer group or checked website page has been absent for 10 minutes (`GONE_AFTER_MS`), judged only by complete, current inventories of its kind. The 10 minutes are measured between the inventories' own times, so it takes a later inventory to end a case; the same one read again counts once. The collector and discovery cases of a network generation that a reset replaced end the same way. An inventory with an error, a failed discovery, a stale report, or a host report that lists only the first six of more disks is not evidence of absence, and does not restart the clock. A replaced instance is a new identity: its predecessor's case closes this way, never because the successor is healthy. |
| `expired` | `job_failed`: 24 hours after the failure with no later pass on record (the producer sees finished jobs for a day). `queue_wait`: not seen waiting for 24 hours while the queue was being observed. |
| `ignored_job` | `job_failed` for a job listed in `remediation.ignoredCiJobs` (see the README). |
| `superseded_run` | `job_failed` for a job of a `pull_request` run that its pull request had left behind: by GitHub's record the pull request was merged, closed or pushed to after the run's attempt began and before the job started, or, where the job says so itself, while it was running and before its failing step (the README, "Failed jobs of a run its pull request has left behind"). As a rule such a failure is never filed: the web process has GitHub's answer within a minute or two, and the sidecar waits up to five minutes for it. A case with this reason is one that was filed because GitHub could not be asked in time. The evidence says which it was (`how`: `merged`, `closed` or `pushed`), the pull request (`pull`) and when (`since`). Any other failure of the same job is filed. Known and accepted: the author of a pull request can keep failures of its own jobs from being filed by closing or pushing to it before the job starts, and a job that starts after its pull request moved on is dismissed however it fails, a failure of the runner under it included; what such a run does to a runner shows as `Failed · superseded` on the CI page and through the runner, disk and pool faults. Not the `superseded` below, which is a release task's. |
| `no_baseline` | `aws_egress`: every instance of the group was replaced, so it has no baseline to be compared with ("Data transfer out" below). |
| `no_blocks` | `aws_collection_failed` for the block list: no address is blocked any more, and a pass that read every region left no deny on record, so there is nothing left to apply ("The block list" below). |
| `superseded` | A release compatibility task whose release has a newer one in the same `major.minor` line. A release is superseded only by a newer release; a prerelease by any newer version. A superseded release is never opened as a task. |

A maintenance hold does not keep a closed case open: an operation on a network
does not preserve the cases of the hosts it replaced.

Cases resolved before the receiver was retired can carry the reason
`compatibility_report` (a release task its worker reported on). No rule gives
that reason any more.

DynamoDB scale-in controls are informational only when fresh complete collection
proves the exact alarm, action and target-tracking policy/resource association.
The collector requires read-only `application-autoscaling:DescribeScalingPolicies`
in the checked-in status IAM policy. Names alone never suppress alarms; denied,
partial, stale or mismatched evidence keeps the warning actionable. Correction
of an old generic warning records explicit classification evidence and is shown
as **Monitoring corrected**, not table recovery. No scaling policy is modified.
A verified control is in `ALARM` whenever its table is idle, so no case is filed
for it; an alarm that fails verification is filed as `aws_alarm` as before.

## The sidecar

The unprivileged `STATUS_MODE=incidents` sidecar is the **single writer** of
`data/incidents/state.json`. The rest of `/data` is read-only to it; it has no
cloud, SSH or Docker credentials and makes no network request. Every minute it
evaluates network state, CI reporters, the GitHub queue, the AWS inventory,
runtime-health results and data transfer report, the block list with what the
agent found at the network ACLs, and the website page checks, and writes the
file. Its container is healthy while
the file is less than three minutes old.

Deploy `compose.yml` together with `incident-compose.yml`. The deployment
script includes this override while the file
`/etc/dash-status/incidents/compose.env` exists; the override itself no longer
reads anything from that file. The web container gets the read-only token for
`GET /api/issues` and `GET /api/remediation` as a restricted file
(`INCIDENT_API_TOKEN_FILE`), never through Git, container environment text,
command-line arguments or build layers.

The settings of the retired receiver (`INCIDENT_WEBHOOK_URL`,
`INCIDENT_HMAC_FILE`, `INCIDENT_ALERT_WEBHOOK_FILE`) are ignored when they are
still set.

The Go deployment binary remains pinned by `DASHNET_REF`; enabling monitoring
must not implicitly upgrade a network or adopt a newer deployment recipe.

### The state file across releases

A state written by the release that still delivered events holds an `outbox`
of waiting events, possibly a `quarantined` list, the receiver's last answer in
`delivery`, and a `stall` record. The first cycle of this release drops all
four: `outbox` is written as an empty list, `delivery` as
`{ "configured": false }`, and the other two are gone. Issues, their ids,
revisions and times are untouched, and the revision counters first take in any
higher revision that only a waiting event remembered.

That earlier release can read the file again: it finds an empty `outbox`, which
it requires, and treats the rest as a state with no receiver contacted yet.
Going back to it also needs what its own `incident-compose.yml` asks for: the
three receiver variables in `compose.env` and the HMAC secret file.

## Settings

Both are in `settings.json` under `remediation` and are described in the README.

- `excludedCiHosts`: CI reporter IDs whose cases are left out of triage and of
  the case list. The observations stay; the cases are kept exactly as they are
  and neither end nor are revised while the host is excluded.
- `ignoredCiJobs`: jobs whose failure is a verdict on the change under test.
  No case is filed for them, and cases already filed end as `ignored_job`.

## Recognised change: upgrades are held, not reported as new

Expected downtime is held, never resolved and never hidden. A held issue stays
open, marked `suppressed`, and is not revised. Triage puts it in its `held`
pile, so it opens no incident and wakes nobody. When the hold ends, a fault
that is still present is revised with fresh evidence and is new to triage.

Under a hold nothing is proven and no quiet sample counts, so a host comes out
of an operation with the engine's own helper container
(`dashnet-<id>-<host>-render`), read in the second it was being removed.
Nothing proves a container that is gone healthy: it took `QUIET_SAMPLES` (ten
cycles, ten minutes) after the hold to drop it, triage counts a fault after
three, and a host in order was filed as a critical incident 23 minutes after
the operation that built it. A case therefore marks that helper when it was
read under a hold and never outside one (`heldFaults`). It is known by three
things together: its name, Docker's state `removing`, and that it belongs to
no compose service. The first valid probe after the hold decides: a helper it
reports is a fault like any other from then on, and one that Docker no longer
lists is dropped at once; a case with nothing else ends as
`absent_after_hold`. A probe that could not list the containers (it succeeds,
with `containers` null and the failure among its `errors`) drops nothing, and
neither does a host that cannot be observed. Every other container takes its
quiet samples as ever, also one that stopped under the hold and was removed
without a replacement: no other rule would report a sidecar that is missing.
No other kind of fault is ended this way either: a report without it need not
have looked. A host left with nothing but its Tor sidecar's exit check then
waits the fifteen minutes of that check (`TRIAGE.md`), not three.

| Signal | Holds | Ends |
| --- | --- | --- |
| Dashboard operation confirmed/running | the network | terminal status, or lease expiry |
| Dashboard operation **succeeded** | the network | 20 minutes after it finished |
| dashnet journal claimed by another runner | the network | 20 minutes after release; at once if the journal records an error |
| Container recreated (started under 20 minutes ago, `RestartCount` 0, running, never exited before) | that host, the network's endpoint checks, its EC2 status check | 20 minutes after the last such start |
| Host rebooted (uptime under 20 minutes) | same | 20 minutes after boot |
| Two or more hosts changing at once | the network, except a host in a crash loop | when fewer than two are changing |

`server/change-activity.js` derives the observational signals from the fresh
probe every cycle, so a manual `docker compose pull && up` of the quorum
server, or a hand-run Testnet upgrade, is recognised without a dashboard
operation. A container that had stopped and was started again as it was
(`docker start` after a kill, a stop or a crash, and likewise `docker restart`
or `docker compose restart`; Docker keeps the time of its last exit, and a
recreated container has none) is a service brought back, not a planned change:
it holds nothing, so what is still wrong around it stays actionable. A restart
that changes neither image nor configuration is therefore not held; it is over
before a fault counts. After a reboot the hold rests on the host's uptime
alone. A crash loop under a restart policy increments `RestartCount` and is
not a planned change; seen in a fresh probe, it ends that host's hold at once,
even inside the settle window an earlier clean start opened. A network hold
inferred from other hosts changing does not cover that host either: its fault
and its EC2 status check stay actionable while the rest of the network stays
held. A dashboard operation or a journal claim still holds every host, since
restarts are part of the operation. Failed, cancelled and interrupted
operations get no settle window, and a journal that records an error also ends
rolling inference for that operation. Holds are bounded: a host is held at most
90 minutes per episode and a network at most three hours, so a recreate loop,
or a journal claim left behind by a crashed runner, becomes actionable. Mainnet
and external networks are never held by inference.

An abandoned operation record expires after 35 minutes without a saved progress
update, with an absolute 24-hour cap, so it cannot silence monitoring for good.

## Website pages

The website collector on the status host (`monitoring/websites`, a systemd
timer, every five minutes) reads a list of pages and writes for each whether it
still is the page it should be, and if not, what is wrong: `shape` in
`data/websites/report.json`. The sidecar turns that into issues of the domain
`website`, with the site as scope and the page's path as target:

| Code | Severity | When |
| --- | --- | --- |
| `page_unreachable` | critical | The page did not answer, answered with an HTTP error, or could not be read within the collector's limits, on two readings in a row. |
| `page_shape` | warning; critical with a defacement marker or a download link that points somewhere else | The page answers and is not what it should be (another address, title or text, almost no text, most of its text changed at once), and was not in order on the reading before either. Also a faucet on the collector's list (`FAUCETS`) that holds less than its limit, or does not say what it holds. |
| `website_stale` | warning | The collector's page checks are older than 15 minutes (three collections), dated ahead of the clock, or were never made. |
| `page_challenged` | info | Cloudflare answered the collector with a challenge instead of the page, on two readings in a row: the page cannot be checked from the status host. Review only: triage opens no incident for it and wakes nobody. A challenged reading files no other fault of the page. From the second in a row the page's open `page_unreachable` and `page_shape` end as `cannot_be_checked`, a closure and not a recovery: nothing would ever say they recovered. It ends when a reading is let through. |
| `site_challenged` | warning | More than half of a site's pages are in that state at once ("Under Attack" mode at Cloudflare): monitoring is blind there. One fault for the site, in the site's incident. |

One failed reading files nothing (`PAGE_FAILURES`). The collector keeps two
counts: readings in a row not in order, and the last of those in a row with no
answer. So a page with an open `page_shape` that times out once gets no
`page_unreachable`, and its case is neither ended nor revised; and a page that
goes from no answer to a maintenance page has its `page_unreachable` end and a
`page_shape` filed on that same reading, so it is never without a case.

A page fault ends on a later reading of that page that is in order
(`page_unreachable`: that answered). Two endings are closures, not recoveries:
`accepted_change`, when a page that changed most of its text at once has stayed
that way for a day and the collector takes it as it is; and `target_removed`,
when the page is taken off the collector's list, or when the collector writes
no page checks at all any more (an earlier collector put back: a report that
can be read and has no such section), ten minutes after that was first seen. A
report that is missing or cannot be read ends nothing.

What is wrong is in the evidence as codes with the collector's detail, which
is never text of the page nor an address it links or leads to. The report is
read through an allowlist (`pageChecks` in `server/websites.js`), and a detail
that does not have the form of its code is dropped. A console whose collector
writes no page checks has no website issues at all, stale or otherwise.

## Data transfer out

Every 30 minutes the agent (`agent/aws-egress.js`) asks CloudWatch for
`NetworkOut` of every instance, by the hour, for the last 15 days, in each
region that has something running, and writes what each network sent against
what it usually sends: `data/aws/egress.json`. The sidecar turns that into
issues of the domain `aws`, with the region as scope and `egress:<group>` as
target. The definitions are constants at the top of the collector:

- **Group**: the instances of one region that belong to one network, as
  discovery tells it: the tag `dashnet:network`, else the tag the settings name
  (`aws.tagKey`, `DashNetwork`), else a name `dn-<network>-<role>-…`.
  Everything else is the group `other`.
- **Hours and days**: only complete hours count, and an hour is complete a
  quarter of an hour after it ended (CloudWatch is still filling it in until
  then). An hour with no datapoint is 0, except among the last six (below).
  Days are 24-hour blocks counted back from the last complete hour.
- **Baseline per day**: the median of the 14 days before the last 24 hours,
  counting only days that begin after the group's first datapoint. With fewer
  than 7 such days the group is `learning`.
- **Recent**: the last 6 complete hours, against a quarter of the baseline day.

| Code | Severity | When |
| --- | --- | --- |
| `aws_egress` | warning | `above`: the last 6 hours are at least 1.5 times what was expected **and** at least 25 GB more. |
| `aws_egress` | critical | `high`: at least 4 times **and** at least 100 GB more. |
| `aws_collection_failed` | warning | A region did not answer, a query came back in part or not at all, or a group's last six hours have a gap (target `cloudwatch:GetMetricData`, one warning a region; for a gap the evidence names the groups); or the report is older than two hours, dated ahead of the clock or cannot be read (scope `account`, target `egress`). |

A group that is above stays so until it is under 1.25 times **or** under 15 GB
more, and one that is far above stays that until it is under 3.25 times **or**
under 80 GB more: a rise that hovers at a threshold is one case at one
severity. The case ends, as a recovery, on a later report that says `normal`
for the group. Two endings are closures: `target_removed`, when the group has
been absent for ten minutes from reports in which everything was read and that
were made from a whole, current instance listing; and `no_baseline`, when all
of a group's instances were replaced and it is `learning` again, so that
nothing would ever say the transfer came down.

**What was not measured is never read as a fall.** A region that did not
answer has no group in the report at all. Neither has a group with a baseline
for which, in one of the last six hours, fewer than nine in ten of the
instances that were running (and launched by then) have a datapoint: that hour
was not measured, and datapoints that have arrived for some of a group and not
yet for the rest would read as a fall. Such a group is not judged in that report, and the
report lists the gap as an error. **A raised group is let down only by complete
hours**: one that was `above` or `high` (remembered included) goes back to
`normal`, or from `high` down to `above`, only in a report in which every
instance due has a datapoint in each of the six hours, because the one
instance whose hours are late may be the one that sends the most (ten
instances, one of them sending 196 GB: 2.86 times with its hours, 1.23 without
five of them). Until then it is not judged either, with the same error. A rise
is still taken from nine in ten, and so is a group that stays where it was. In
all these cases its cases neither end nor
recover, and what the report before said of it is not repeated; only that it
was above, and since when, is remembered for the report that can measure it
again. The same holds for a region that dropped out of the instance listing
(the listing failed there, or is more than 30 minutes old): the group is
forgotten only when it is measured, or when a whole, current listing and a
region that answered say there is nothing of it to measure.

The evidence is the figures (baseline per day, last 24 hours, last 6 hours and
what was expected, the ratio, since when), up to eight instances that are
furthest above their own median of the same days, and **who is taking it**: the
host probe lists, for each node, the peers on Dash Core's P2P port that are not
masternodes and have been sent 256 MiB or more on their connection as it
stands (the five it is sending to fastest). The agent adds them up per network
and address and marks one a `candidate` when monitoring measured that address
taking bulk data from several of our nodes at once:

- **Each host counts for itself.** A host counts for a peer when on that host
  alone the peer has been sent 256 MiB or more at an average of 100 kB/s or
  more. A candidate has at least 3 counting hosts of one network, and three
  times what the third-largest of them sent it is 2 GB or more: three hosts
  each carried about 670 MB, and no one host can supply the 2 GB for the
  others. What a single host adds to the sums that are shown is capped (10 TB,
  1 GB/s).
- **It is an IPv4 address of the public internet.** An IPv4 address written as
  IPv6 (`::ffff:…`) is that IPv4 address. IPv6 peers are listed and are never
  candidates.
- **It is not ours.** Not an instance's public or private address, an Elastic
  IP or a NAT gateway, by an inventory in which every such listing answered and
  that is at most 30 minutes old; and not inside `aws.neverBlock` of the
  settings (IPv4 addresses and CIDRs, at most 100: our hosts outside this AWS
  account, people, services). With an inventory that cannot say, or a
  never-block list that cannot be read, there are no candidates at all. The
  first report after the agent starts waits, up to five minutes, for the
  inventory scan of that process.

A report keeps 20 peers a network, candidates first, and says for each in which
regions its counting hosts are and what they measured there. The evidence of a
fault (one network in one region) holds the candidates with three counting
hosts in that region, each with `share` and `takenBytes` from those hosts
alone ("The block list" below says what the two mean). A candidate is a
measurement, not a verdict.

Peer addresses are third parties'. The collector takes them out of the probe
result before it is kept (`takeBulkPeers`): they are never in
`state/<network>.json`, so no view of a network can show them, and wait in a
file of the agent's own (`<AGENT_PRIVATE_DIR>/peers/`, removed when its network
is no longer configured). From the report they reach administrators, the
incident reader and the triage worker only (`GET /api/aws/egress`, the evidence
of the issue). **Nothing a peer chose itself leaves the host.** Its client name
(`subver`) is kept only as one of a fixed list of clients we know (`DashCore`,
`opentxs`, `dash-spv`, `rust-dash-spv`, `rdashd`, `dash-p2p`, `bitcore`,
`dashj`, `dash-seeder`) with a version of digits and dots; anything else is
`other`. The probe and every reader hold the same list (`shared/egress.js`; a
test compares them). An address is kept only in its canonical spelling, and one
with a zone (`%…`) not at all.

A console whose agent has made no report has no faults of this kind, stale or
otherwise, and none of its cases ends. An agent whose role may not read the
metric (`cloudwatch:GetMetricData` in the status IAM policy) writes a report
with one error for each region: warnings, in the incident of the other AWS
collection faults.

Not noticed: a group younger than 7 days; a rise slow enough, or one that has
lasted more than a week, since it is the baseline by then; a rise under 25 GB
in six hours. `NetworkOut` counts traffic inside AWS as well as to the
internet, so the figures move with the bill and are not the bill. An instance
that no longer exists is not in the past either: after a host is replaced its
group's baseline is short of what the old one sent, so replacing half a group's
instances can read as a rise; and terminating a group's only old instance
leaves it `learning`, which closes an active case as `no_baseline`. Peers are
known only for networks the console probes (not mainnet), only for Dash Core's
P2P port, and only as they are when a report is made: a taker that reconnects
often stays under 256 MiB a connection and is not listed. A peer that
completes MNAUTH (a registered masternode) is never listed, whatever it takes.
A taker on fewer than three of our nodes is listed and is no candidate.

### The block list

A **block** is one outside IPv4 address that the console denies at network
ACLs: one entry, `deny`, all protocols, `<address>/32`, inbound and outbound (a
network ACL is stateless, so both directions are denied), on **every network
ACL that somebody tagged for it**, in the regions the account runs instances
in. The list is `data/aws/blocklist.json`, written by the web process alone
(`server/blocklist.js`); each block records the address, since when, by whom,
why, for which incident, and until when, and the list keeps what it let go
(`lifted`, below). The agent applies it (`agent/aws-blocklist.js`): asked every
minute, it makes a pass every ten minutes, and at once when the list changed.
**Without a list file it makes no call at all**: a console that never blocked
anything never reads or touches an ACL. (Once the file exists, an emptied list
is still a list: the agent goes on reading the tagged ACLs every ten minutes,
to remove what has run out.)

**Which ACLs: a tag, and IAM holds the console to it.** The list is applied to
the network ACLs that carry the tag `DashStatusBlocklist` = `managed`, and to
no other. The agent asks AWS for those alone (the filter
`tag:DashStatusBlocklist`), checks the tag again on what comes back, and never
looks further at any other ACL. Which ACLs are tagged is the operator's choice,
and it is how mainnet's VPCs are kept out: **a measurement on one network must
never change another network's ACLs unless somebody tagged them.** The IAM
policy (`deploy/iam/status-blocklist.json`) says the same where the console
cannot unsay it: `ec2:DescribeNetworkAcls` on `*` (it has no resource-level
form), and `ec2:CreateNetworkAclEntry` and `ec2:DeleteNetworkAclEntry` on
`arn:aws:ec2:*:*:network-acl/*` only under the condition
`aws:ResourceTag/DashStatusBlocklist` = `managed`. To put a VPC in:

```sh
aws ec2 create-tags --region us-west-2 --resources acl-0123456789abcdef0 --tags Key=DashStatusBlocklist,Value=managed
```

To take one out, remove the tag: the denies in that ACL stay as they are, the
console can no longer see or change them, and they are deleted by hand. With
an address on the list and no tagged ACL in any region it looked at, a pass
does nothing and says so (`NoTaggedNetworkAcl`, "no network ACL is tagged for
the block list"): a fault for the account, until an ACL is tagged or the list
is empty. (A pass that could not read a region, or had no region to look at,
does not say it.)

**It removes only what it has a record of.** The console works in rule numbers
1 to 40 of each direction. Nothing outside them is ever created, changed or
deleted. Inside them, for an entry that is a deny of every protocol for one
IPv4 address:

- the address is **on the list**: adopted as it is, whatever its number, and
  never duplicated;
- the address is one **the list let go**: deleted. The list let an address go
  when somebody unblocked it, when its block ran out, or when the guard rails
  refuse it now. The record is in the list itself: `lifted` is
  `[{ address, at, by }]`, written when an administrator unblocks (`by` is the
  account) and when a write drops a block that has run out (`by` is
  `{ "expiry": true }`, and `at` is when it ran out); a block that has run out
  and is still in `blocks` counts as let go too. `lifted` is kept for 90 days,
  the newest 200, and an address that is blocked again leaves it;
- the address is one **the list has no record of**: `unowned`. It is left
  where it is, reported in the state (number, direction, address), and shown to
  administrators on the AWS page as "in place, not on the list". **It is never
  deleted.** That is a rule somebody made by hand, or one whose record is gone
  (a list file restored from a backup, a lift older than 90 days that could
  not be applied). To make it the console's to remove, block the address (the
  rule is adopted) and unblock it.

Anything else in those rule numbers (an allow, another protocol, a wider CIDR,
IPv6) is `foreign`: left alone, reported by number and direction. A missing
entry is created at the lowest free number.

What that means for a deny of one address that a person made by hand at rule
10, inbound and outbound:

| The list | The rule made by hand |
|---|---|
| there is no list file | untouched: no call is made at all |
| is there and empty | untouched; reported as `unowned` |
| holds that address | adopted as the block; nothing is added beside it |
| holds another address | untouched and `unowned`; the other address gets its own rule |
| held that address, and the block ran out | deleted |
| held that address, and it was unblocked | deleted |
| let that address go weeks ago, and the rule was made since | untouched and `unowned`: the lift was finished before the rule existed |

**A lift is applied once.** A lift is named by its address and its date. When a
pass that read every region finds no deny of that address left on any ACL it
has on record (after its own deletions), the lift is finished, and the agent
writes that down in its state (`lifted`: address and date). A finished lift is
never acted on again: a deny of that address that somebody makes afterwards is
`unowned`, like any other the list has no record of. Until then (a delete
refused, a region not read, an ACL that lost its tag and still holds the deny)
the lift is tried on every pass. Blocking the address again and unblocking it
is a new lift, with a new date. **If `blocklist-state.json` is lost, the record
of what is finished goes with it**, and every lift the list still has (90 days)
is applied once more: a deny of such an address made by hand in the meantime is
then removed with it. Somebody who restores or deletes that file should know.

**Adopting a hand-made rule.** Putting an address on the list adopts a deny of
it that is already there, and from then on that rule is the console's: when
the block runs out, or is unblocked, the rule is deleted. To keep a rule that
was made by hand for good and have the console know of it, block the address
with `days: null` ("until removed"); to keep it and have the console leave it
alone, do not put the address on the list.

**"In place" means in effect.** The first rule that matches decides, so a deny
that sits behind a lower-numbered entry of the same direction that allows a
range the address is in does nothing. Such a deny is kept (it takes effect the
moment the allow goes) and is **not** counted as in place: the ACL reports
`ShadowedByLowerRule`, which is a fault for its region. A block is in place on
an ACL only when it is in effect inbound and outbound. (Any allow whose IPv4
range holds the address counts, whatever its protocol and ports: the console
does not work out which traffic still gets through.)

**A region that could not be read keeps its record.** When the ACLs of a region
cannot be listed, the state carries that region's ACLs as the pass before left
them, marked `read: false`: a deny that was in place there is in place until a
pass has seen otherwise, also after the address was unblocked. A region is
looked at while instances run in it, and for as long as the last pass could not
read it or left a deny on record there.

**When a region cannot be read**, and never will be again (the region was
disabled for the account, the role lost it for good), its fault stays open and
nothing is called over, for as long as the agent's state has that region
marked `read: false`. Nothing in the console clears that, on purpose: the
console cannot know what is in ACLs it cannot read, and "nobody can look" is
not "nothing is there". The way out is an operator's, by hand:

1. confirm, in the VPC console or with the CLI and other credentials, that the
   region's network ACLs hold no deny of the list in rules 1 to 40 (or delete
   what they hold);
2. stop the agent, remove that region's entry from `regions` in
   `data/aws/blocklist-state.json`, and start the agent.

With nothing running there the region is then not looked at again. If something
does run there, it is read again on the next pass, and the fault returns for as
long as that fails.

**An ACL that loses its tag while it holds denies is not forgotten.** The agent
may still read it (`ec2:DescribeNetworkAcls` is not bound to the tag; only the
two calls that write are): an ACL it has on record with a deny in place that no
longer comes back with the tagged ones is asked for by its id. While it exists
and holds a deny for an address the list still has something to say about
(blocked, or let go and not finished), it stays in the state as `untagged`
with what is in place, is a fault of its region ("a network ACL that holds
denies is no longer tagged for the block list"), is shown to administrators on
the AWS page, and nothing is called over. **Nothing is ever written to it**:
an unblock does not reach it, and its lift waits. It leaves the record when it
no longer exists or no longer holds such a deny. So, to take an ACL out of the
list for good: unblock or delete what it holds first, or delete its denies by
hand after removing the tag. Putting the tag back makes it one of the list's
ACLs again, and what was waiting is applied.

A failure on one entry or one ACL is recorded and does not stop the others.
What the agent found is in `data/aws/blocklist-state.json`: when, for which
`seq` of the list, account-level errors, the lifts it has finished (`lifted`),
and for each region whether it was read, and for each ACL its id, its VPC,
whether it lost its tag (`untagged`), the addresses in effect in each
direction, `foreign` entries (number and direction only), `unowned` denies
(number, direction, address) and errors (names only).

**Guard rails** (`blockRefusal` in `shared/blocklist.js`, one function for
every path that writes, and asked again by the agent when it applies the
list). An address is refused, with the reason, when it is not a single IPv4
address (no CIDR; **IPv6 cannot be blocked in this version**); when it is not
an address of the public internet; when it is one of ours (an instance's public
or private address, an Elastic IP, a NAT gateway); when the inventory cannot
say which addresses are ours right now (a listing missing, or older than 30
minutes): then **every** block is refused; when it is inside `aws.neverBlock`
of the settings, or that list cannot be read; when it is blocked already; and
when 12 addresses are blocked (`MAX_BLOCKS`: an ACL holds 20 rules a direction,
its default rules included). These are the rules that make a peer a
`candidate` or not, so what monitoring offers can be blocked, and what cannot
be blocked is never offered. An address that becomes ours, or is put on the
never-block list, after it was blocked is lifted from the ACLs on the next pass
and reported (`AddressRefused`). The cap holds when the list is applied as
well: whatever the file holds, the agent applies the 12 oldest blocks in force
and reports the rest (`TooManyBlocks`).

**Lifting does not need the inventory; putting a deny in place does.** With an
inventory that is missing, incomplete or old, or a never-block list that cannot
be read, a pass creates nothing and still removes what the list let go
(unblocked, run out), and what is on the list and already denied stays. With
blocks in force it says which of the two is in the way (`InventoryIncomplete`,
`NeverBlockUnreadable`): a fault for the account. So one listing that fails in
one region never keeps an unblocked address denied.

**A never-block list that cannot be read is not an empty one.** When an entry
of `aws.neverBlock` in `settings.json` is no address or CIDR, the rest of the
settings stands and the list is taken as unreadable by the agent and the web
process alike: no peer is a candidate, nothing is blocked by anybody, and
lifting goes on. **It does not stand in the way of any other change to the
settings**: giving or taking away somebody's access, the Settings page, the
devnet versions all save, and carry the list through as the file has it, entry
for entry (the page is shown `"unreadable"` in its place). Only a write that
itself sets a list that is none is refused. It is put right by correcting the
entry in the file, or by a save that sets a list that is one. The same holds
for the agent when `settings.json` cannot be read at all (the built-in defaults
have no list, and that is not "nothing is ours").

**Expiry.** An administrator's block lasts 30 days unless they say otherwise (1
to 365 days, or kept until removed); the triage worker's lasts 7. One that has
run out is not in force from that moment: the agent removes it on its next
pass, and the list moves it to `lifted` with its next write.

**Who may block.** An administrator (a signed-in session, or an admin API
token) blocks and unblocks any address the guard rails allow, with a reason;
who is an administrator is read from the settings on each of these requests.
One more refusal holds for everybody who blocks, the worker included: **the
address the request itself comes from** (as nginx hands it on, which is what
the rate limits go by), so that nobody cuts off the connection they are
working through. (nginx is the one proxy hop in front of the console. Behind a
second one, a CDN or another balancer, that address would be the hop's, and
this refusal would protect nobody: it is not provided for.)

**The triage worker's part is narrower.** It blocks only what monitoring
itself measured, where it may repair, and only so much. All of these hold, and
each has its own refusal:

- somebody has said which outside addresses are ours: `aws.neverBlock` in the
  settings is **not empty** ("nobody has said yet which outside addresses are
  ours (settings: aws.neverBlock)"). An administrator's own block does not
  need this;
- no administrator unblocked this address in the last **30 days** ("lifted by
  an administrator on <date>"). A person's unblock holds against the worker; an
  administrator may block the address again. A block that merely ran out holds
  nothing;
- the worker has fewer than **3** blocks of its own in force ("the worker's
  three blocks are in use; an administrator has to look");
- the data transfer report is at most **45 minutes** old (one collection and
  half of the next), and the address is a `candidate` in it;
- the incident it names is open and has an `aws_egress` fault whose evidence
  names that address, and that incident's `fixing` is `on`, which for this
  fault means `aws:egress` is set to `repair` by name and the master switch is
  on;
- at the rate it is taking now, the address would explain at least **0.2** of
  the rise, and the nodes that measure it there have really sent it at least
  **5 GB**. Both figures are in the evidence of the fault, for each peer, and
  both are of one network **in one region**: a network in two regions is two
  groups, two faults and two incidents, and a peer is in the evidence of a
  region only when three of its counting hosts are there, with what those
  hosts measured. `share` is the bytes per second those hosts measure, for six
  hours, over the group's `excessBytes` (0 to 1, four decimals, never rounded
  up: 0.195 is not a fifth). `takenBytes` is what those hosts have sent the
  address on their connections as they stand. A bystander that happens to be
  on three nodes at 400 kB/s is 0.048 of a rise of 180 GB, and is an
  administrator's to decide.

**What `share` does and does not establish.** It compares a rate with a rise.
It says how much of the rise this address *would* explain if it had been
taking at its present rate for the six hours the rise is measured over. It
does not say that it has. A connection that is twenty minutes old at 6 MB/s
reads 0.72 against a rise of 180 GB, and has taken 7.2 GB; the rise began hours
before it connected. The 5 GB of `takenBytes` keep out a connection of a few
minutes, and no more than that. So: **a node that starts a fast first sync from
several of our nodes while a rise is open looks, for its first hour, the same
as what the rise is made of, and the worker can block it for 7 days.** That is
the owner's stated preference (err towards blocking), written down here so
that nobody takes `share` for proof. What is done about it: an administrator
unblocks the address, and from then on the worker cannot block it again for 30
days. The worker's blocks last 7 days, not 30, for the same reason.

The numbers are `WORKER` in `shared/blocklist.js`. **The worker cannot
unblock**: it can cut an address off and cannot let one back in. A candidate is
blocked once: the evidence and `GET /api/aws/egress` mark a peer `blocked`, and
a blocked address is no reason to act again. A block does not end the fault;
monitoring does, when the transfer comes down.

**Lifting one by hand.** On the AWS page (Unblock), or
`DELETE /api/aws/blocks/<address>`; the agent removes the entries within a
minute or two, also when the AWS inventory is stale. If the console is not to
be had: in `blocklist.json`, set the block's `expiresAt` to a time in the past
and add 1 to `seq`. The agent then lifts it everywhere, because a block that
has run out is one the list let go. **Do not simply delete the block from the
file**: the list then has no record of the address, and its denies stay in
place as `unowned`. (To repair that: add
`{ "address": "…", "at": "<now, ISO>", "by": { "expiry": true } }` to `lifted`
and add 1 to `seq`. The date has to be a new one: a lift with a date the agent
has already finished is not applied again.) Deleting the deny entries in the VPC console works at
once and does not last while the address is on the list: the agent puts them
back. A rule that is "in place, not on the list" is removed in the VPC console,
or by blocking and unblocking its address. To stop the console changing an ACL,
remove the ACL's tag; to stop it changing any, withhold the IAM policy
(`deploy/iam/status-blocklist.json`): passes then fail, and say so.

**When the list is not applied** monitoring files `aws_collection_failed`
(warning, target `blocklist`, in the incident of the other AWS collection
faults): for the account when the agent made no pass in 30 minutes, a change
was not applied within 10, or a pass reported something that concerns the whole
list (no tagged ACL, an inventory or never-block list that keeps blocks from
being put in place, more blocks than are applied, an address refused); for a
region when a pass could not read it or ran into an error there (a call
refused, no free rule number, a deny that is not in effect, an ACL that holds
denies and lost its tag). They end on a fresh pass that applied the list as it
is now without an error; a region that was not read is never called recovered.
They are closed as `no_blocks` only when nothing is blocked any more and a pass
that applied the list as it is now, and read every region it knows of, left no
deny on record. An address that was unblocked and is still denied, or was in
place in a region that cannot be read or in an ACL that lost its tag, keeps the
fault open. **A pass that looked at no region has seen nothing**: with nothing
running anywhere and the agent's state file gone, it has no region to look at,
and it neither closes nor recovers a fault, unless the list never held an
address (no block, nothing in `lifted`). Such faults end when a region is read
again.

Limits: IPv4 only. One address, not a range: somebody who moves to another
address is a new address, and an address can pass to somebody else, which is
why blocks expire. 12 at a time. A network ACL cuts the address off from
everything in those subnets, in both directions, not only from Dash Core's
port; subnets whose ACL is not tagged are not protected at all. Regions with
nothing running are not looked at (a region where a deny was left is, until it
is removed). A new ACL is not tagged by anybody but its operator: a VPC made
after the tagging is outside the list until its ACL is tagged. Whether an ACL
is associated with any subnet is not checked. Nothing is blocked at security
groups, CloudFront or load balancers.

**Rolling back.** The release before data transfer out was monitored knows
neither `aws_egress` nor the target `aws:egress`. Put back, it cannot end an
open `aws_egress` case, nor the `cloudwatch:GetMetricData` and `egress`
collection cases: they stay open until this release returns. And it reads a
saved `aws:egress` policy override as a policy entry it cannot read, which
pauses repair for everything until the policy is saved again. So before going
back: clear the `aws:egress` override on the Remediation page, and file those
cases as known or wait them out. That release has no block list either: its
agent applies nothing and removes nothing, so denies that are in place stay in
place, past their expiry, until this release returns or somebody deletes them
in the VPC console. Unblock what should not outlast the rollback first, and
wait for the pass that removes it (the AWS page says "in place on 0 of …" no
more, and nothing is "unblocked and still denied"). `blocklist.json` and
`blocklist-state.json` are left where they are: the older release reads
neither, and this one, when it returns, finds its record of what it let go and
removes those denies then. A list file that is deleted or restored from an
older copy takes that record with it: what is still denied is then "in place,
not on the list", and stays until somebody removes it by hand. A state file
that is deleted takes with it which lifts are finished and which regions and
ACLs hold a deny: every lift of the last 90 days is applied once more (a rule
made by hand since for such an address goes with it), a region with nothing
running is no longer looked at, and an ACL that lost its tag is no longer
known. Leave both files alone unless there is a reason not to. The tags on the
network ACLs and the IAM policy can stay through a rollback; a release that
does not know the block list makes no call that they allow.

## Upstream release compatibility tasks

A network is built from three components: Dash Core, Platform and Tenderdash. A
new release of any of them can break `dash-network-go` before anyone deploys
it, so each published release becomes one issue: check `dash-network-go`
against that exact release.

| Repository | GitHub ID | Issue code |
| --- | --- | --- |
| `dashpay/platform` | 424232911 | `platform_release_compatibility` |
| `dashpay/dash` | 19352450 | `core_release_compatibility` |
| `dashpay/tenderdash` | 283521505 | `tenderdash_release_compatibility` |

GitHub delivers to the status server:

- `POST /api/webhooks/github/release` (the original
  `/api/webhooks/github/platform-release` is the same handler and keeps
  working). The signature (`X-Hub-Signature-256`) is checked over the raw body
  with the secret in the file named by `GITHUB_RELEASE_WEBHOOK_SECRET_FILE`;
  without it the endpoint answers 503. `deploy/wake-hooks-compose.yml` names
  `/hooks/release-webhook.secret`, which is
  `/etc/dash-status/hooks/release-webhook.secret` on the host (root, group
  1000, mode 0440, like the wake hooks' secrets): the deploy script adds that
  compose file whenever the directory exists, so the receiver keeps its secret
  across deploys. On each repository the webhook is:
  that URL, content type `application/json`, the shared secret, **Releases**
  events only.
- Only `published` is acted on, for a repository whose name and ID both match
  the table. Pre-releases count. A release promoted later, or redelivered, is
  the same release and creates nothing new.
- What is kept is repository, release ID, tag, pre-release flag and times, in
  `data/release-inbox/<repository ID>-<release ID>.json`. **The title and
  release notes are never stored or passed on**: they are upstream free text
  and must not reach an agent as instructions. The tag must look like a
  version.
- The incident sidecar turns each record into one `maintenance` issue (scope
  `dash-network-go`, severity `info`), with `mode: code-and-tests-only` and
  `liveChangesAllowed: false` in its evidence. Triage takes it as new, like
  any other issue. A release of any of the three repositories becomes a task
  at once.

A task ends when a newer release of its line supersedes it. Nothing else ends
one: the version-bound report that used to resolve a task came through the
retired receiver, and no replacement for it exists. A worker's report on the
incident (`TRIAGE.md`) is recorded there and does not end the issue.

Not covered: images with no GitHub release (nightlies, forks, patched tags).

## Coverage and remaining limits

| Domain | Current evidence | Explicit limits |
| --- | --- | --- |
| Networks | Fresh collector/discovery, per-host evaluated faults, endpoints, Core/Platform/DAPI/service checks | Existing inventory scope; mainnet remains a limited observer, not fleet ownership. No production payment/transaction sent as a synthetic check. |
| CI | Every registered reporter including never-seen hosts, measured freshness, disk/memory, unavailable runners, failed jobs and stale/long queue | Only registered reporters/known repositories; failed tests are not necessarily infrastructure faults. No human-idleness inference from runner-idle alone. |
| AWS | Inventory freshness/errors, EC2 system/instance checks and scheduled events, existing CloudWatch alarms, review-only unattached resources, data transfer out of each network against its own baseline with the outside peers taking it | Existing alarms only, not automatic alarm provisioning. No target-group health, AWS Health API, S3/application SLO checks or cost-anomaly/budget detector yet: data transfer is measured in bytes sent by instances, not in dollars, and not for load balancers, NAT gateways, CloudFront or S3. Empty alarm sets are not proof of service health. |
| Websites | Ten pages of dash.org every five minutes from the status host: reachable, at their own address, with their title and text, no defacement marker, download links where they should be, no sudden change of most of the text | One vantage point, HTML only: no scripts run, no images or styles are fetched, and what a visitor's browser renders is not looked at. dash.dev is timed on the Websites page and not checked. Not noticed: a change that keeps a page's title, phrases and most of its words; a page that is wrong on every other reading; a download behind a link with no file extension. |
| Pipeline | Freshness of the sidecar's state: `stale` in every answer, HTTP 503 from `GET /api/issues`, the container health check. Triage moves nothing on a stale state. | Nothing outside the status host notices that the host, or the sidecar, has stopped. |

`dash-network-go`'s artifact resolution proves architecture/digest availability,
not Platform Explorer compatibility. Explorer is launched by `status`'s auxiliary
service code, outside the Go core component contract. PE 2.5.3's Platform 4.1
codec cannot handle newer V2 document transitions. A replacement requires the
real failing block fixture, protocol-aware handlers, isolated replay through tip,
and immutable artifact pins; restarting/skipping a block is not a repair.

## Validation

Run the Node tests with an executable `TMPDIR` when `/tmp` is mounted noexec,
then lint and the frontend build. The tests cover private API projection,
positive-only resolution, every rule that ends a case, pagination failure, and
the first cycle over a state of the release that still delivered events.

Before a rollout preserve the image ID, compose files and settings. Verify no
active network operation before replacing the agent.
