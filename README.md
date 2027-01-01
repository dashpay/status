# Dash Status

Live infrastructure board and operator console for DCG-run Dash networks
(testnet, active devnets, limited mainnet observer signals), served at
https://status.testnet.networks.dash.org.

## How it works

```
EC2 (tag DashNetwork=<net>, Name dn-<net>-<role>-<n>)
        │ discovery every 5 min
        ▼
   agent ──SSH every 30 s──▶ every host: agent/probe.py (read-only)
     │                         Docker, Core RPC, Tenderdash RPC/P2P, DAPI gRPC,
     │                         Insight, faucet, wallets, load/mem/disk, bulk peers
     │  writes /srv/dash-status/data/state/<net>.json
     │
     │  reads  /srv/dash-status/data/requests/*.json   (from web)
     │  runs   dashnet managed-import / enroll / plan / upgrade / deploy / doctor
     ▼  writes /srv/dash-status/data/ops/<id>.{json,log}
   web ─── public board, GitHub sign-in, deploy form, review, live logs, settings
```

- **agent** (`STATUS_MODE=agent`) is the only process with credentials: the
  status host's IAM role (`dash-status-server`: EC2 describe, Instance Connect,
  dashnet journal; for console devnets also EC2 launch/teardown of
  dash-network-go-tagged resources, IPAM addresses, and Route 53 A records named
  `insight|quorums|explorer|faucet|dapi|seed-*.<devnet>.networks.dash.org` only, with
  existing testnet/mainnet/Moutai names denied) and its own SSH key. When the key is not yet authorized on a
  newly discovered host it pushes it once through EC2 Instance Connect. Host keys
  are pinned per instance ID. Deployments use the
  [dash-network-go](https://github.com/dashpay/dash-network-go) `dashnet` CLI,
  built into the image from its `main` branch.
- **web** (`STATUS_MODE=web`) has no cloud or SSH access. It evaluates agent
  state (every status carries its reason), serves the UI and SSE updates, writes
  operator settings, and queues operation requests.
- **legacy** (`INVENTORY_PATH` set) is the original single-network Testnet API
  (`/api/nodes`, `/api/events`, …), kept for existing consumers; see
  [API compatibility](deploy/API-COMPATIBILITY.md).

## Operating

Sign in with GitHub. Access is per GitHub account (bound to the numeric user id)
and managed by admins in **Settings → Access**: look up a login, choose a role
and networks, save.

| Role | Can |
| --- | --- |
| viewer | see granted networks in full detail (including private ones) and operation logs |
| operator | deploy, restore and health-gate the granted networks |
| admin | everything, on every network: settings, users, new devnets, Platform resets, deletion |

**Existing managed networks:** *Deploy* chooses nodes, components and
image tags (Docker Hub suggestions, architecture check). The agent imports live
state, enrolls nodes that are not yet enrolled (no restarts) and plans with images
pinned by digest. Nothing changes until the plan is confirmed; execution withdraws
one host at a time behind dashnet health gates, with live progress and log.
Also *Restore stopped*, *Health gate* and *Enroll*.

**New devnet** (admins): name, sizing, component versions and service settings;
the agent runs dash-network-go `resolve` and `provision-plan` (read-only) and shows
the footprint, cost estimate, pinned digests and DNS names for review. After
confirmation: `provision` (BYOIP addresses) → `bootstrap-plan` → `host-trust` →
`bootstrap` → `deployment-plan` → `deploy` (Core, EvoNode registration, quorums,
Platform) → services → `doctor`. Every stage resumes after interruption, with the
exact dashnet binary the plans were made with. The devnet appears on the board
while it is built. Each devnet's wallet host also runs:

- `quorum-list-server` → `https://quorums.<name>.networks.dash.org` (SDKs take the Core devnet name, `<name>`, as `devnetName`; chains older dashnet named `<name>-g1` also get `quorums.<name>-g1`)
- DAPI seeds `seed-1..3.<name>.networks.dash.org` (443 and 1443): Caddy on the wallet host with hostname certificates, spread over every validator's gateway
- Platform Explorer (Postgres, indexer, API, per-devnet frontend) → `https://explorer.<name>…`
- dash-faucet from source, with its own funded wallet topped up every 15 minutes → `https://faucet.<name>…`
- Caddy with Let's Encrypt for all three.

Console devnets can be upgraded (dash-network-go `upgrade-plan`/`upgrade`, Drive,
DAPI, gateway, helper or Tenderdash, one validator at a time), have their services
re-applied from Settings defaults, and be deleted (instances, disks, BYOIP
addresses, DNS). A deleted devnet's name can be used again: the new devnet starts from
empty files and a new registry entry, and dash-network-go replaces the EC2 journal
record only when that record shows the old network's addresses were released.

**A devnet run by hand, Core only.** When the nodes of a console devnet are taken
over by hand for a test that needs Core alone (Platform and the services switched
off, the chain started again under another devnet name), its entry in
`data/devnets.json` says so, and the board then describes what runs instead of
calling all of it down:

```json
"coreNetwork": "devnet-pq25",
"images": { "core": "dashpay/dashd:<tag>@sha256:<digest>" },
"coreOnly": { "note": "pq25: Platform and the services are off on purpose", "since": "2026-12-06T19:23:00Z" }
```

`coreNetwork` is the chain Core reports and `images.core` the image the nodes run
(`hostImages`, where the entry has it, names an image per host and comes first:
correct or remove it). `coreOnly` is `true` or an object; anything else is not a
declaration. With it set, Core is judged as everywhere (chain, sync, ChainLocks,
masternode state, a stopped Core, miner or Tor container, the Core image),
Platform is not looked for, containers of Platform and the services that are not
running are listed as facts, the service names are not checked, what earlier
operations pinned is not compared, and no fault is filed for any of it. A service
that does run is judged as ever. The console runs **no operation** on such a
devnet but its deletion: upgrade, health check, services and Platform reset are
refused, an operation that was queued or confirmed before is closed instead of
run, and an earlier one cannot be confirmed or resumed (cancel it). Its plan no
longer describes what runs there, and using it would undo the work. The entry is
edited on the host, as the file's owner and written whole in one rename; no form
and no API sets the key (`settings.json` cannot), and removing it makes the devnet
an ordinary one again. Connect still shows the facts of the
deployment the console made, under a line that says so; it does not learn the new
chain's genesis or masternode records, and revealing the devnet's private keys
there is refused (the plan and the chain no longer agree).

**Platform wipe/redeploy** (admins, dashmate devnets including console-created dashnet deployments) follows the
Platform reset rulebook: baseline and private backups on every HPMN and the seed,
image staging, a fresh ChainLock anchor verified everywhere and a canary on a
temporary dashmate home — all before review. After confirmation: wipe Platform on
all HPMNs, reset only the seed's Tenderdash data, apply images/anchor/epoch writing
only `config.json`, rendered Platform files and `dynamic-compose.yml`, start, and
verify READY, images, consensus, epochs (config/env/parsed), DAPI TLS and Core
preservation. Each stage must succeed on every target before the next.

For **console-created dashnet devnets**, wipe/redeploy accepts target Drive, DAPI,
Tenderdash, gateway and helper versions. The helper follows the Drive tag unless
explicitly selected; epoch settings are preserved. Preparation resolves immutable
architecture-specific pins, stages the target release and canaries every validator.
Preparation binds the exact validator instance IDs and addresses to the deployment
plan and uses the target helper in an isolated copy of each dashmate home. Release-required Core RPC access and compatibility migrations are included in the
same review/confirmation. Whether a release would change Core is decided on what it
renders (Core's and Tor's Compose services and every file of the live `core/`
directory), not on the helper's option tree: an option a config migration adds or
reshapes without changing any of those does not refuse a reset, and the review names
it (`coreOptions`; "Core config unchanged" is then not claimed). Such an option enters
the live config with the target's whole config when the reset is applied, not before.
RPC users and their passwords must stay as they are. `requireUnchangedCore` forbids a
Core migration (a changed `dash.conf`, a restart), not an option that renders nothing.
A reset onto Platform 5.2 from an earlier line is read as dashnet reads it: when Compose
may pull (`pull_policy`, which 5.2 sets on every service) is no part of what Core runs
with; Core's fingerprint label is compared in the form it is in and kept (dashnet's
recipes before `79f69fec` counted `pull_policy`, the later ones leave it out), and the
Platform services, which a reset creates anew, get the form dashnet writes now;
and the rendered genesis may carry `app_state`, which must be exactly the first protocol
version its own `app_version` names. A selected PV is also written to dashmate's
`initialProtocolVersion` option where the helper's migration put one, because 5.2 writes
`app_state` from that option, and `app_state` is what Drive reads under Tenderdash 3. After withdrawing Platform, the controller migrates
affected Core/Tor services together (up to 32 validators per batch), preserving Core image, chain, data
mounts, credentials and identities. Mining pauses only in a quiet DKG window and
stays paused across restart and fleet READY/sync checks, then resumes before final quorum-link verification so block production can drive convergence; an independent 15-minute
lease also resumes it after controller loss. Core migration is bounded to ten
minutes per host/phase; the lease renews before each phase. Original backups and resumable per-host receipts are retained. Parallel mode is reset-only (all Platform services must already be withdrawn); existing reviewed rolling plans keep their original order. Wallet Core is never restarted.
Confirmation removes only the owned Drive/Tenderdash chain-data volumes and
restarts Platform through dashnet's Compose project. Core data, Tor settings, registrations,
node identities, TLS certificates, wallet/miner/web hosts and log volumes are
preserved. The on-host Platform anchor/identity metadata and the console's Connect
files follow the verified reset; historical creation plans are not rewritten.
Native execution claims dashnet’s authoritative journal with an exact revision check
before wiping. Failures keep the non-expiring claim for the same operation’s Resume.
After verification, host receipts, runtime image pins, the genesis anchor and the
console’s current version choices are committed; future Deploy uses that state.
No reset is auto-confirmed. Failed stages retain backups and per-host receipts
for resume. A full destructive end-to-end reset is not part of UI smoke tests.

**Settings** (admins): probe/discovery cadence, thresholds, access, new devnet
defaults (placement, sizing, versions, services) and per network: EC2 tag, chain,
visibility, deployability, balance visibility, observation window, timeout and
checked endpoints (HTTP, DAPI gRPC-Web, or a Platform Explorer site with its API
on `api.<host>`). Applied on the agent's next cycle;
AWS account/region changes take effect after an agent restart.

**Mainnet** is a deliberately limited observer board, not a mainnet-support-fleet monitor. A separately managed Evolution fullnode observer reports Core ChainLocks and stall state, Platform block progress and stall state, the public quorum-list-server, and the count of large PoSe bans. The `mainnet-support` EC2 fleet is not discovered or probed by this application, and no Mainnet operations are exposed. The observer report is token-scoped and contains only public chain/service facts. The web container reads `MAINNET_REPORT_TOKEN` from `/etc/dash-status/mainnet.env`; the observer host uses the same secret in `/etc/dash-mainnet-observer/env`. Install `deploy/dash-mainnet-observer.service` only on the dedicated observer/fullnode host.

**Genesis sync** is one tile on the Testnet and Mainnet pages. A separate host replays Platform from block 1 with the newest published Drive every night ([dashpay/infra, `platform-sync`](https://github.com/dashpay/infra/tree/master/platform-sync)) and posts where its node is and how the last replay ended to `/api/platform-sync/report`. The report is token-scoped (`PLATFORM_SYNC_REPORT_TOKEN`, read by the web container from `/etc/dash-status/mainnet.env`; the sync host keeps the same secret in `/etc/platform-sync/report-token`), schema-checked, and holds only public facts. A report older than 15 minutes shows as `no report`.

## Infrastructure pages

Visible to any account with access (any role).

**CI** (`/ci`) covers the self-hosted GitHub Actions runners. Each runner host
runs [ci/reporter/dash-ci-reporter.py](ci/reporter/dash-ci-reporter.py) from
cron every minute. It uses Python 3.9+ and the standard library only, and is
read-only on the host. It POSTs to `/api/ci/report` with the host's own bearer
token. Each report carries:

- host load, memory, disk and Docker usage;
- per runner (native directory or Docker container, on the host or reached over
  SSH, e.g. in a VM): registration, runner version, listener/worker state, the
  running job and the size of `_diag`;
- for a [dash-ci-pool](https://github.com/dashpay/dash-ci-pool) host (`DASH_CI_POOLS`), its pools and, from
  `sandboxes.json` next to their status, the `fbox` sandboxes it hosts and the last day's totals. A worker that runs
  without a pool is listed as `"sandboxes": ["/path/sandboxes.json"]` in the reporter's config;
- every finished job, parsed from the listener log (`Runner_*.log`), with
  repository, workflow, run and branch taken from the job's worker log.

A dash-ci-pool pool replaces each runner after one job, so it is often a few short
of its size for a minute. It is marked **below size** only when it has less than half
its runners (starting ones count), or when every report for five minutes had it short.

Undelivered jobs are kept and retried. A new host needs an admin to issue a token
on the CI page, then:

```sh
DASH_CI_TOKEN=dcr_... DASH_CI_RUNNERS='[{"dir":"'$HOME'/actions-runner"}]' sh ci/reporter/install.sh
# a runner in Docker: DASH_CI_RUNNERS='[{"container":"dash-ci-runner"}]'
```

A runner in a VM (or on any machine the host can SSH to) is listed with `ssh`,
the arguments that reach it, ending with the destination: `{"ssh": ["-i",
"/path/key", "-o", "IdentitiesOnly=yes", "user@localhost"], "container": "name"}`,
or with `"dir"` for a runner installed there. SSH runs in batch mode, so the far
end's host key must already be in known_hosts. The key's `authorized_keys` line
should force
[ci/reporter/dash-ci-gate.py](ci/reporter/dash-ci-gate.py), which runs only the
reporter's read-only commands on that runner's `.runner` and `_diag` (not its
credentials) and lists only its processes, through a prefix such as the VM's
exec command:

```text
restrict,from="127.0.0.1,::1",command="/usr/bin/python3 /path/dash-ci-gate.py --dir /runner --container name -- /path/vm-exec" ssh-ed25519 AAAA...
```

`/api/ci/queue` also lists, for each pool host, the share of its CPUs another build would get and its speed (how long its jobs took in the last 14 days against the same
jobs on other hosts; 100 is typical). dash-ci-pool uses them to give jobs to the fastest host with room. The endpoint is
public, so a host is listed by a hash of its controller's name.

The web adds queue times (GitHub job `created_at` → `started_at`) and the jobs
currently waiting for a self-hosted runner. It gets these from the GitHub API for
public repositories, authenticated with the OAuth app's client credentials (5000
requests/h). Data is kept in `data/ci/` for 30 days. It also asks GitHub, once
for each failed job of a pull request's run, whether the pull request had moved
on by then ("Failed jobs of a run its pull request has left behind", below).

**CI history** (`/ci/queue`, `/ci/usage`, `/ci/workflows`, `/ci/failures`) covers every
GitHub Actions job in the org, whichever runner it used:

- **Overview** (`/ci/queue`) starts with what needs a look: long waits, labels no runner
  has, runner hosts that stopped reporting, workflows failing on their default branch, runs
  GitHub refused to start, schedules that stopped, workflows failing more than usual, jobs
  that got slower, full caches, and gaps in the page's own data. The rules are in
  [server/ci-attention.js](server/ci-attention.js). They only show here: none of them files an incident.
- **Usage** (`/ci/usage`) adds up runner time, jobs, failures, run times, waits, lost time
  and re-runs over 24 hours, 7, 30 or 90 days. It groups by repository, workflow file, job,
  runner labels, runner type, runner group, trigger or result and, signed in, by runner,
  branch or who started the run. Every row opens into the next level, and the address
  holds the view, so it can be linked to.
- **Workflows** (`/ci/workflows`) lists every workflow file, including those that are off or
  never run, with its last run, default branch, schedule and usage, and each repository's caches.
- **Failures** (`/ci/failures`) shows what fails on default branches now, flaky jobs (failed,
  then passed when the same commit was run again), the jobs that fail most and at which step.

Runner time is that of jobs that finished in the window, and counts at the time they
finished. Run times are of jobs that succeeded. Skipped jobs are left out. A name with a pull request
number or an id in it is folded into one (`reconcile (…)`). Signed out, only public
repositories are counted, without branches, people, runner names or links.

The same answers are public JSON: `/api/ci/usage?window=7d&by=file&repo=dashpay/platform`,
`/api/ci/jobs?mode=recent|failed|longest|waited`, `/api/ci/steps`, `/api/ci/failures`,
`/api/ci/workflows`, `/api/ci/caches` and `/api/ci/attention`. Filters are named like the `by` groups.

- Data is in `data/ci/ci.sqlite` (jobs and runs for 100 days, step times for 35), written and
  read by a thread of its own ([server/ci-store.js](server/ci-store.js)), so a wide window
  never holds up the site. Finished jobs come from the org webhook. On the first start the
  14 days in `org-queue-history.jsonl` are taken over, without trigger, branch or runner.
- Once a minute [server/ci-runs.js](server/ci-runs.js) reads from GitHub what the job event lacks:
  new runs (their workflow file, trigger and result), workflow files and cache sizes. While
  the hourly budget has room to spare it goes back 14 days and reads the jobs of runs whose
  events were missed. It uses the credentials of the sweep below, so without
  `CI_QUEUE_GITHUB_TOKEN` private repositories have no workflow file or trigger, unless the org
  webhook also sends **Workflow runs**.

**Live queue** (`/ci/live`) lists every workflow job in the org that is waiting
for a runner or running, on GitHub-hosted and self-hosted runners alike. Jobs held
before they ask for a runner (an environment approval, or a concurrency group) are
counted and listed apart, since they say nothing about runner capacity. Runner wait
is measured from when a job was seen queued after any such hold. A job first seen
already running is timed from its creation (a hold the server never saw would count
as wait), unless that exceeds 24 h; a job seen held and then running is left out. Jobs are grouped by
their `runs-on` labels, with the wait so far, the 24 h median and p90 wait, and when
a runner last took that label set. A job with no update for 2 hours (no webhook
event and no sweep that could read it) is marked unverified, and dropped only once
older than GitHub allows in its state: queued 24 h, running 5 days, held 30 days. Runs queued for over 24 hours,
which GitHub will never start, are listed separately so they can be cancelled. Signed out,
the page shows public repositories only, without branches, links or runner names.

**Capacity by runner labels** (same page as the live queue, over 24 h, 7 days or 14 days) shows, per
`runs-on` label set, how much runner time its jobs used and how long they ran
(median, p90, longest), how many ran at once (time-weighted average, p95, peak,
next to the runners our dash-ci-pool pools have now), and how often it was **at
capacity**: the share of the time some job with those labels had already waited
over a minute for a runner, so a job queued then would have waited too. The minute
of grace leaves out a normal pickup (a hosted VM or a single-use runner starting).
A strip shows when it happened, and selecting a row lists the jobs that used the
most runner time. Jobs the sweep finds gone without a completion event are counted
until halfway between when they were last seen and that sweep.

- An org webhook keeps the page live. In the org settings, under Webhooks, set the
  payload URL to `https://status.testnet.networks.dash.org/api/ci/github-webhook`,
  the content type to `application/json`, and a random secret. Select the
  **Workflow jobs** event, and **Workflow runs** to have the workflow file of private
  repositories and of new runs at once. Put the same secret in `/etc/dash-status/oauth.env` as
  `CI_WEBHOOK_SECRET=…` and redeploy. Without it, the endpoint answers 404.
- Every 15 minutes, a sweep of the REST API covers repositories pushed in the last
  60 days. It adds jobs queued before the webhook existed, drops jobs whose
  completion was never delivered, and finds stuck runs. It uses the OAuth app
  credentials, which cover public repositories only. With
  `CI_QUEUE_GITHUB_TOKEN=…` (a fine-grained token with read-only *Actions* and
  *Metadata* on all dashpay repositories), it covers private ones too. Without
  the token, private repositories rely on the webhook alone. The sweep stops
  while fewer than 1500 requests remain this hour, leaving the rest for the
  runner page.
- State is kept in `data/ci/org-queue.json`: active jobs, finished jobs for 24 h,
  and label sets served for 30 days. Finished jobs for the capacity view are
  appended to `data/ci/org-queue-history.jsonl` and kept for 14 days; on first
  start it is seeded from the 24 h of finished jobs. Set `CI_QUEUE_ORG` to change the
  organisation (default `dashpay`).

**AWS** (`/aws`) is an account-wide, read-only inventory collected by the agent
through the inline policy [status-inventory](deploy/iam/status-inventory.json)
on `dash-status-server`:

- Every 10 minutes, across all enabled regions: instances, EBS volumes, Elastic
  IPs, NAT gateways, load balancers, Lambda, DynamoDB, CloudFront and S3.
- Every 6 hours: ECR repository sizes, snapshots and instance-type facts.
- Every 12 hours: Cost Explorer month-to-date by service, daily cost and the
  month-end forecast. Each request is billed at $0.01.

- Every 30 minutes: data transfer out. CloudWatch `NetworkOut` of every
  instance, by the hour for 15 days (`cloudwatch:GetMetricData`, charged $0.01
  per 1,000 metrics: one per instance each time), summed per network and region
  and compared with its own baseline; and, from the host probe, the peers that
  take bulk data from several nodes at once. Stored in `data/aws/egress.json`;
  definitions and limits are in [INCIDENTS.md](deploy/INCIDENTS.md#data-transfer-out).

The page lists idle resources that still bill: unattached volumes, unassociated
EIPs, stopped instances' EBS, and unbounded ECR repositories. Data is stored in
`data/aws/inventory.json`.

`GET /api/aws` is that inventory for an account with access, and totals for
everybody else. `GET /api/aws/egress` is the data transfer report: for
everybody, each group's baseline per day, last 24 hours, last 6 hours against
what was expected, state and series; for an administrator, the incident reader
(`INCIDENT_API_TOKEN_FILE`) and the triage worker also the instances that send
the most and the peers with their addresses. An account that is no
administrator gets the public answer. HTTP 404 until the agent has made a
report.

The agent's role needs every action in
[status-inventory](deploy/iam/status-inventory.json). `cloudwatch:GetMetricData`
was added for data transfer out: until the role has it, the report holds one
error per region and the console files a warning for each
(`aws_collection_failed`), nothing more.

`aws.neverBlock` in the settings (optional; not on the Settings page, edit
`settings.json`) is a list of at most 100 IPv4 addresses or CIDRs that are ours
although this AWS account does not list them: hosts elsewhere, people,
services that must never be cut off. An address inside it is never marked a
candidate in the data transfer report, and can never be put on the block list;
one that is put there afterwards is lifted from the network ACLs on the agent's
next pass. **Fill it in before the triage worker is to block anything**: while
it is empty or not set the worker blocks nothing (an administrator still can).
An entry that is not an address or a CIDR does not take the other settings down
with it and does not read as an empty list: the list is then "cannot be read",
which means no candidates and no new blocks from anybody, while unblocking
goes on, until the entry is corrected. Other changes to the settings (access
included) still save, and carry the list through as the file has it.

```json
"aws": { "accountId": "…", "region": "us-west-2", "tagKey": "DashNetwork", "stateTable": "…", "neverBlock": ["198.51.100.7", "203.0.113.0/24"] }
```

**The block list.** The console can deny an outside IPv4 address at the network
ACLs that somebody tagged `DashStatusBlocklist` = `managed` (one `deny` for
`<address>/32`, inbound and outbound, in rule numbers 1 to 40): see
[INCIDENTS.md](deploy/INCIDENTS.md#the-block-list) for what a block is, which
rules the console removes and which it only reports, the guard rails and how
to lift one by hand.

- `GET /api/aws/blocks`: the active blocks and what the agent found at the
  ACLs (denies that are "in place, not on the list" included), for an
  administrator, the incident reader and the triage worker; `{ "count" }` for
  everybody else.
- `POST /api/aws/blocks`: an administrator session or an admin API token sends
  `{ "address", "reason", "days" }` (`days` 1 to 365, 30 by default, `null` for
  kept until removed). The triage worker sends
  `{ "address", "incident", "reason" }` and may block only an address that a
  data transfer report of the last 45 minutes measures as a candidate, that at
  its present rate would explain a fifth of the rise or more in the region the
  incident is for, and that the nodes there have really sent 5 GB or more; for
  an open incident that names it and that it is allowed to repair; at most
  three blocks of its own at a time, never an address an administrator
  unblocked in the last 30 days, and not while `aws.neverBlock` is empty. Its
  blocks last 7 days. For everybody, the address the request itself comes from
  is refused. 201 with the block; 400 malformed, 403 not allowed for this
  caller, 409 refused by a guard rail or by the state of things.
- `DELETE /api/aws/blocks/<address>`: an administrator session or an admin API
  token. The worker cannot unblock.

Two things have to be in place before a block reaches an ACL, and both are the
operator's:

1. **Tag the network ACLs the list may be applied to**
   (`DashStatusBlocklist` = `managed`). The agent asks for those alone and
   never looks at another. Leave mainnet's untagged: a measurement on one
   network must not change another network's ACLs unless somebody tagged them.
2. **The inline policy** [status-blocklist](deploy/iam/status-blocklist.json)
   on `dash-status-server`: `ec2:DescribeNetworkAcls`, and
   `ec2:CreateNetworkAclEntry` and `ec2:DeleteNetworkAclEntry` on network ACLs
   that carry that tag only (`aws:ResourceTag/DashStatusBlocklist`). It is
   separate from the read-only inventory policy on purpose.

**Without them the block list does nothing**: blocks are kept on the list, and
the console says why they are not in place (a warning, `aws_collection_failed`
with target `blocklist`: no tagged ACL, or the call that was refused).
Removing an ACL's tag, or withholding the policy, is the way to keep the
console from changing an ACL. A console on which nobody has blocked anything
makes no ACL call at all, policy or no policy. The list is
`data/aws/blocklist.json`; what the agent found is in
`data/aws/blocklist-state.json`.

## Develop

```sh
npm ci --include=dev
npm test && npm run lint && npm run build
npx playwright install chromium
node scripts/browser-check.mjs        # fixture state, public + operator flow, CI/AWS pages, screenshots in artifacts/
STATUS_MODE=web STATUS_DATA_DIR=./data PUBLIC_ORIGIN=http://localhost:3001 npm start
```

## Deploy

Every push to `master` is built for arm64 and amd64 by
[publish.yml](.github/workflows/publish.yml), with the same build and smoke test
as the pull request checks, and pushed to
`ghcr.io/dashpay/status:sha-<revision>`. Nothing is built on the status host: it
has two cores, and a build there has taken the site down.

The `dashnet` engine in the image is the `dash-network-go` commit in
[deploy/dashnet.ref](deploy/dashnet.ref). Moving the console to a newer engine
is a pull request that changes that file. To try an engine without one, run
"Publish image" by hand with `dashnet_ref`, and deploy the resulting tag with
`DEPLOY_IMAGE`.

On the status host:

```sh
sudo /opt/dash-status/src/deploy/deploy.sh             # origin/master
sudo /opt/dash-status/src/deploy/deploy.sh <revision>  # any published revision; this is also the rollback
DEPLOY_ONLY=web sudo -E /opt/dash-status/src/deploy/deploy.sh   # web and the key helper only
DEPLOY_CHECK=1 sudo -E /opt/dash-status/src/deploy/deploy.sh    # pull and check the image, roll nothing
```

The script that runs is the one in the host's checkout, which is the revision
deployed last. A host whose checkout is older than this script has to take it
from the revision being deployed, once:

```sh
cd /opt/dash-status/src && sudo git fetch origin
sudo git show origin/master:deploy/deploy.sh > /tmp/deploy.sh && sudo sh /tmp/deploy.sh
```

The script pulls the image, checks that it was built from that revision, moves
`/opt/dash-status/src` to the same revision (the compose files come from it),
retags `dash-status:current` and rolls the services of
[deploy/compose.yml](deploy/compose.yml) and of each sidecar whose directory
exists on the host. It refuses a full rollout while an operation is queued or
running, because that restarts the agent. If the stack is not healthy within two
and a half minutes it puts the previous image and revision back. It keeps two
images, the running one and the one before, and writes one line per run to
`/var/log/dash-status-deploys.log`. nginx proxies `/` and `/api/` to
`127.0.0.1:3006`; the legacy routes in
[nginx-legacy-api.conf](deploy/nginx-legacy-api.conf) go to the legacy container
on `127.0.0.1:3002`. Operation history and agent state survive redeploys; an
agent restart during a running operation marks it interrupted (resumable).

### AWS credentials on the host

The host's role is for the agent alone. The metadata service allows two hops, so
without a rule any container could take it. The agent has a bridge of its own
(`dash-agent`, [deploy/compose.yml](deploy/compose.yml)) and
[deploy/metadata-guard.sh](deploy/metadata-guard.sh) drops what any other
container on a Docker network sends to the metadata service. A container with
`network_mode: host` is the host as far as the network goes and is not held by
it, so none of the compose files may use that (a test checks it). Install it once, **after** a full
rollout of a revision that has the bridge, or the agent loses its access too:

```sh
sudo cp /opt/dash-status/src/deploy/dash-status-metadata-guard.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dash-status-metadata-guard
sudo /opt/dash-status/src/deploy/metadata-guard.sh status
```

Once the unit is installed, `deploy.sh` sets the rule after every rollout by the
network the running agent is on: on with the bridge, off without it. So going
back to a revision from before the bridge, by hand or after a failed rollout,
does not cut the agent off. When the rule cannot be set, the script ends with
exit code 3 and leaves the healthy stack running. A revision from before the
bridge has no guard script either, so a reboot on it comes up without the rule:
that is meant, its agent needs the access. Docker does not depend on the unit,
so that a firewall error does not take the console down. Coming forward again from such a revision uses its
older `deploy.sh`; afterwards run `sudo systemctl restart dash-status-metadata-guard`.

### Separate Mainnet observer

Mainnet is report-only and never an EC2/support-fleet target. On the authorized
fullnode host, install `deploy/mainnet-observer.py` under `/opt/dash-mainnet-observer/`
and the matching service/timer under `/etc/systemd/system/`. Configure root-only
`/etc/dash-mainnet-observer/env` with `MAINNET_REPORT_TOKEN`, `STATUS_URL` and
`OBSERVER_COMPOSE_PROJECT` (the exact local fullnode Compose project). The web
container receives the matching credential via `/etc/dash-status/mainnet.env`.
Enable `dash-mainnet-observer.timer`; the bounded oneshot runs every minute,
never concurrently, and retains independent progress clocks in its StateDirectory.
The root service needs the host Docker socket to execute only read-only RPCs in
that project; it has no AWS/SSH credentials. Do not give the web process this socket.

Missing reports expire after three minutes. Core and Platform stalls require
30 minutes without progress in a continuously sampled, synced observer; initial
sync and collection gaps remain unknown. PoSe totals come from Core's whole-network
masternode list, not the quorum server's subset. A large-ban alert defaults to
20 newly banned masternodes over an hour; historical bans remain visible without
triggering this alert. The quorum-list check requires both nonempty masternode and
quorum JSON responses. No payouts, signing operations or fleet mutations occur.

## Functional monitoring evidence

The network page and `summary.monitoring` report eight independent areas: quorum/ChainLocks,
wallet/faucet outcomes, Explorer queries, DAPI/Drive queries, Platform consensus, Core behavior,
role services and upgrade convergence. Probes are read-only: they never submit payments or mine blocks.

- DAPI `getEpochsInfo` exercises Drive. Insight queries a recent block, its transaction and an address.
- Last-day faucet-wallet sends and legacy faucet records are checked for confirmations/InstantLocks.
  No recent traffic means **unproven**, not a successful synthetic payout. Legacy queue checks are
  labelled separately from the public faucet's `/api/status`; no recipient, user IP, promo code or txid is exported.
- DKG phases/aborts, threshold commit signatures, round/proposer, set membership and voting power are facts,
  not claims that this fleet is the entire network or that a rotating nonmember is unhealthy.
- Miner service/container, CoinJoin state, Grafana DB, Prometheus targets, Elasticsearch and Kibana
  health are observed where available. Protected endpoints and unprobed VPNs stay explicitly unobserved.
- Bounded one-hour progress history survives agent restarts. Failed/gapped samples, replacement instance
  identities and initial sync cannot establish a chain stall. Payment and restart deltas are per sample.
- Confirmed, actually executing operations establish per-node/component image targets. Pending review
  never changes intent; active rollout, awaiting a fresh post-operation sample, drift and absent targets
  are separate. Mutable tags are compared as tags; digest evidence is used when the reviewed target pins a digest.

New functional failures can expose old service problems hidden by homepage-only checks. Inspect the
individual source and timestamps before changing the monitored service.

## Machine-readable issues and triage

`GET /api/issues` aggregates network, CI and AWS issues, with a redacted public
view and a scoped authenticated detail view. An `incidents` sidecar derives them
every minute; see [how they are derived, how a case ends and coverage
limits](deploy/INCIDENTS.md). Triage sorts the open ones, groups what is new into
incidents and wakes a worker for them; see [triage](deploy/TRIAGE.md). The console
sends issues nowhere: the delivery to a repair receiver on another host was
retired in November 2026. Retired Moutai is no longer a default network.

### Operation-aware remediation maintenance

Confirmed/running mutating console operations automatically hold the faults of
their managed Testnet/devnet network. Preparation/review and read-only doctor
requests do not. Raw health stays visible; other networks, Mainnet, CI and AWS
are not held. The Remediation page lists networks in maintenance even when no
incident exists yet.

A held issue stays open and is marked as held: triage opens no incident for it
and wakes nobody. The API and triage read operation records directly, not the
collector's delayed/missing native journal field, so a hold shows at once and
does not wait for the sidecar's next cycle. A worker already repairing
something is not stopped; its own live-operation ownership checks remain
mandatory. A narrow race between an operation starting and a worker being woken
is not a distributed lock.

Terminal operations release this hold; healthy recovery requires fresh
post-maintenance measurements. Abandoned operation records expire after 35 minutes
without a saved progress update, with an absolute 24-hour cap, so they cannot
silence monitoring indefinitely. Manual maintenance/journal gates remain separate.

### API tokens for bots

A bot operates networks with an API token instead of a GitHub sign-in. An admin
issues one in Settings → **API tokens** (label, role, networks, optional expiry).
The token is shown once; the console keeps only its SHA-256 in
`data/api-tokens.json`.

```sh
export DASH_STATUS_TOKEN=dst_...        # from a secret store, never a script or a log
api() { curl -fsS -H "Authorization: Bearer $DASH_STATUS_TOKEN" -H 'Content-Type: application/json' "$@"; }
api https://status.testnet.networks.dash.org/api/me
# A health check runs at once and ends succeeded or failed:
id=$(api -X POST https://status.testnet.networks.dash.org/api/networks/devnet-x/ops -d '{"action":"doctor","nodes":[]}' | jq -r .id)
api https://status.testnet.networks.dash.org/api/ops/$id            # status, steps, result, log tail
# An upgrade or a Platform reset prepares a plan and waits in `review` until it is confirmed:
id=$(api -X POST https://status.testnet.networks.dash.org/api/networks/devnet-x/ops \
  -d '{"action":"platform-reset","images":{"drive":"dashpay/drive:5.0.3","dapi":"dashpay/rs-dapi:5.0.3"}}' | jq -r .id)
plan=$(api https://status.testnet.networks.dash.org/api/ops/$id | jq -r .review.planId)   # once status is "review"; read the review first
api -X POST https://status.testnet.networks.dash.org/api/ops/$id/confirm -d "{\"planId\":\"$plan\"}"
```

- A token **acts for the admin account that issued it** and can only narrow that
  account's access: its role is the lower of the two, its networks the overlap.
  Demoting or removing the account takes its tokens with it, on the next request.
  The agent re-checks the account, as it does for a browser request.
- Token requests need no cookie, `Origin` or CSRF value. A request that presents a
  token is that token or nothing; an unknown, revoked or expired one is `401` and
  never falls back to a browser session.
- The CI and AWS pages are not divided by network, so a token sees them in full
  only when its grant covers every network; otherwise it gets the public view.
- Open streams (`/api/stream`, an operation's log) re-check their token as they
  go and end when it is revoked, expires or loses the network.
- If `settings.json` cannot be read or does not validate, token requests answer
  `503`: a token is never authorized by the built-in default settings.
- Tokens operate networks: read granted networks, operations and logs; create,
  confirm, cancel and resume operations their role allows (an `admin` token
  includes devnet lifecycle and Platform resets). They never change settings,
  access, tokens or CI reporters; those answer `403` and need a signed-in
  account.
- An `admin` token reads the **private keys of every devnet**. An `operator` or
  `viewer` token reads them only when it was issued with that box ticked
  (`devnetKeys`), and only for devnets among its networks. A `viewer` token on
  all networks with it reads the keys of every devnet and changes nothing.
  See [Devnet operator keys](#devnet-operator-keys).
- In triage an `admin` token may **remove a known entry**
  (`DELETE /api/remediation/known/<id>`), which puts the faults it covered back
  in front of triage. It files and changes none.
- An `admin` token may set **the repair switch and the remediation policy**
  (`POST /api/remediation/dispatch`, `PATCH` and `PUT /api/remediation/policy`),
  like the account it acts for: a bot that runs a devnet sets it to observe for
  somebody's fault tests without waiting for a browser session. The web process
  logs each change with the account and the token id, and the Remediation page
  shows the token beside the account. An `operator` or `viewer` token is
  refused, and so is the triage worker's own token, which is no account.
  Clearing the activity list stays with the signed-in account.
- One exception in the settings: an `admin` token may change **the versions a new
  devnet starts with**, because it already picks each of them per devnet.
  `PATCH /api/settings/devnet-versions` takes only the keys to change, under
  `images` (`core`, `drive`, `tenderdash`, `dapi`, `gateway`, `helper`, `acme`)
  and `services` (`quorumServer`, `insightImage`, `explorerVersion`); anything
  else in the body is refused. It answers with the resulting defaults and the
  list of changes, and the web process logs each change with the account and the
  token id. A signed-in admin can call it too (with the CSRF value).

  ```sh
  api -X PATCH https://status.testnet.networks.dash.org/api/settings/devnet-versions \
    -d '{"services":{"insightImage":"dashpay/insight:4.0.11"}}'
  ```
- Operations record the account and the token id (`actor.token`), shown as
  "via API token" on the operation and in its log. Issue and revoke are logged by
  the web process with the admin's id. `lastUsedAt` is kept to the minute.
- Revoke in Settings. A token that may have leaked is revoked first and replaced
  after.

### Wake hooks

The machines that run our automation cannot be reached from outside, so GitHub
and the forum cannot deliver a webhook to them. The console takes the delivery
instead (`POST /api/hooks/<name>`; GitHub signs it, XenForo presents the hook's
secret) and wakes a listener that holds a request open from its own side
(`GET /api/hooks/<name>/wait`). A wake carries no data: nothing of a delivery is
stored or passed on, and the listener then looks for itself. A hook may name a
field of the payload that decides whether a delivery wakes anyone (`match`), so
that a repository's `workflow_job` deliveries wake only for the jobs that are
ours. Hooks are files on the status host, not settings;
adding one, the protocol and its limits are in
[deploy/WAKE-HOOKS.md](deploy/WAKE-HOOKS.md). Without `/etc/dash-status/hooks`
both routes answer as if no hook existed.

### Devnet operator keys

Connect → **Private devnet keys** is available to operators of that managed
console devnet (including admins), not viewers or anonymous users. Reveal uses
POST `/api/networks/:name/keys` with the existing session, same-origin and CSRF
checks. Grants reload before and after retrieval. Mainnet/Testnet are excluded.
The ordinary connection files and event stream never contain keys.

A bot calls the same route with an API token that may read keys (above).
Ask for the keys the job needs; an empty body is every key of the devnet, its
spork key included. Write the answer to a file only the job reads, not to a log
or an agent's conversation:

```sh
umask 077
# the voting keys of all validators
api -X POST https://status.testnet.networks.dash.org/api/networks/devnet-x/keys -d '{"keys":["voting"]}' > voting.json
# the owner key of one validator, and the devnet's shared payout key
api -X POST https://status.testnet.networks.dash.org/api/networks/devnet-x/keys -d '{"keys":["owner","payout"],"nodes":["validators-001"]}' > withdrawal.json
```

`keys` takes `voting`, `owner`, `collateral`, `operator`, `platformNode` (per
validator) and `spork`, `payout`, `faucet` (one per devnet). The answer has
`validators[]` with `<kind>PrivateKey` beside the addresses, and `networkKeys`.
A body that is not understood is refused with `400`, never read as "all". `429` means
that another read is running or that this address made six requests within a minute;
wait the seconds in `Retry-After`. `503` means the devnet is not idle or a node's
identity did not verify.

Deploy `deploy/devnet-keys-compose.yml` with the same source image as web.
Create `/srv/dash-status/key-access` owned by uid1000, mode0700; `deploy/deploy.sh`
adds that compose file, and rolls `keys` together with web, on every host where
the directory exists. A hand-run `docker compose` must name the file too: without
it the recreated web has no socket, and a full `up --remove-orphans` removes the
helper. Reveal then answers "the key service is not running on the status host",
and web logs `devnet-key-service-down`. The `keys`
service is a separate, read-only collector, not a network operation runner:
it exposes only a mode0600 Unix socket, checks current network/operator grants,
requires an idle ready devnet, uses existing pinned SSH identities without
provisioning, and verifies EC2 instance, Core chain and on-chain ProTx identities.
It reads only the registered voting/owner/collateral keys and BLS/P2P identities,
plus the devnet's spork/payout/faucet addresses. It never changes or unlocks a
wallet, generates keys, or writes keys to disk. RPC/SSH/TLS credentials are not
returned. Web mounts only the socket directory, never the agent's credentials.

Legacy wallets use `dumpprivkey`. For descriptor wallets the collector matches
the owned address to an existing private P2PKH descriptor, derives its test/devnet
WIF in target-process memory, and asks Core to verify that it resolves to the
registered address. OpenSSL supplies secp256k1 public-key operations over stdin;
neither private descriptors nor scalars enter command arguments or files. The
spork key may instead be held in the managed node's secret store; its address is
verified in the same way. Unsupported scripts or ambiguous/mismatched identities
fail closed. These paths do not convert wallets or change registrations.

Responses are `private, no-store`; audit output contains only actor ID, token ID,
network, the kinds and nodes asked for, and time. UI data clears on hiding, unmount, background tab or five minutes.
Downloads are explicit private JSON files. Failures return a generic error;
never log raw SSH/RPC responses while troubleshooting key access.
For a wallet-side RPC -18, compare `listwallets` with `listwalletdir`: a wallet on
disk need not be loaded. An authorized operator can load the existing wallet with
`loadwallet "dashnet" true` to persist autoload, then recheck exports; the read-only
key service does not load wallets itself. Core can keep processing a timed-out
load request, so reconcile `listwallets`, `getrpcinfo` and wallet scan state before
retrying. Verify the wallet entry in Core's startup settings without restarting
the node solely to test persistence.

### CI host remediation exclusions

An operator can set `remediation.excludedCiHosts` in the persisted `settings.json`
to an array of exact CI reporter IDs (for example, `['strix-pasta']`, using JSON
quotes in the actual file). This excludes host-scoped incidents and failed jobs
from triage and the remediation view without removing the reporter, CI history,
resource observations, or CI page entry. Existing incidents remain recorded,
not falsely resolved, and are left exactly as they are while the host is
excluded. Removing the ID makes them count again after a fresh observation.
This does not stop a worker that is already repairing something on the host;
settle that separately before changing its work.

### CI jobs that are not CI faults

Some jobs fail to say something about the change under test: a pull request
without a milestone, a title that fails the lint, a review bot's verdict. They
are not faults of the runners. List them in `remediation.ignoredCiJobs` in
`settings.json` and no case is filed when they fail; cases already filed for
them are closed.

```json
"remediation": {
  "ignoredCiJobs": [
    { "workflow": "Check PR milestone", "note": "a pull request without a milestone" },
    { "repo": "dashpay/platform", "workflow": "Pull Request Linter" },
    { "repo": "dashpay/dash-evo-tool", "job": "Platform pin guard" }
  ]
}
```

An entry takes `repo`, `workflow`, `job`, `event` and `branch`, and needs at
least a `workflow` or a `job`. Every field given must match; `*` matches any run
of characters and case is ignored. `note` is for the reader. The failures still
appear on the CI page and in its counts: only the remediation cases go. The
console refuses to save a malformed list; a list damaged on disk ignores
nothing. How cases end in general is in `deploy/INCIDENTS.md`.

### Failed jobs of a run its pull request has left behind

A pull request's run can wait in the queue while the pull request is merged,
closed or pushed to. A job that only starts after that runs for a commit the
pull request no longer stands for, and its failure says nothing about the pull
request as it is now (what was merged is on the base branch, whose own runs
test it). `dashpay/platform` fails such a run on purpose: its job "Select
compatible runner image" stops with `This PR run has been superseded`. No case
is filed for such a failure, so it opens no incident and wakes nobody. There is
nothing to configure.

GitHub's record decides, not the job's name (a rule by name would also hide a
selector that is really broken) and never what a job prints alone (any run can
print that sentence). For each failed job of a `pull_request` run in a public
repository the web process asks GitHub once: for the jobs of the run's attempt
and for the pull request, and, unless those two already show that the pull
request still stands for the run, for when the attempt began, for the pushes
to the pull request's branch (in the fork, for a fork's pull request) and for
the job's error annotations.

The pull request has **moved on** when it was closed, merged or not, or when a
push took its branch off the run's commit and the branch was still somewhere
else. A failed job is **superseded** when the pull request moved on after this
attempt of the run began, and

- before the job started, whatever the job is and however it failed; or
- while the job was running and before its failing step began, and the job
  says so itself: an error annotation that reads `This PR run has been
  superseded` (`SUPERSEDED_SAID` in `server/ci.js`), followed by nothing but
  further error lines up to the line on which the process exited. The
  selector's check is its third step, some twenty seconds into the job, and a
  merge can fall into those seconds. Any other job that was already running
  may have failed for a reason of its own, and is filed. (GitHub numbers an
  annotation's line within one step's log and does not name the step. So the
  sentence is tied to "the last thing printed before a command failed", which
  is as near to "the step that failed said it" as GitHub's record goes: the
  sentence printed among other output, with the job failing later, does not
  count.)

Everything else stays a fault, and is filed as before:

- the same job failing in a run its pull request still stands for (a broken
  selector script or a missing image fails those too);
- a job that was running when the pull request moved on and does not say that
  this is why it failed;
- a failure whose step began before the pull request moved on, or in the same
  second, whatever the job says;
- an attempt that began when the pull request had already moved on, which runs
  on purpose: a workflow for `pull_request` with `types: [closed]`, a label
  put on a closed pull request, a re-run somebody asked for afterwards. Where
  GitHub does not say when the attempt began, the failure is filed;
- a pull request that was closed and is open again, and a branch that was back
  at the run's commit when the step began;
- a pull request that is open at another commit in a fork that was deleted:
  its pushes cannot be asked for;
- a job whose record at GitHub cannot be told from another's. The runner's
  report is matched to GitHub's job by name, runner and a start within three
  minutes (the runner's clock against GitHub's). No such job, GitHub not
  calling it a failure, or two that fit: filed;
- runs of any other event (`push`, `pull_request_target`, `merge_group`, a
  schedule), and repositories that are not public: they are not asked about;
- whatever GitHub does not answer: an error, a request that hangs or is
  refused, too few requests left this hour, a push that is not among the last
  hundred on the branch.

**Known and accepted.** Two things follow from the first rule, and both are
meant:

- Whoever can close a pull request or push to its branch can keep failures of
  that pull request's own jobs from being filed, by doing so before the job
  starts. A run that damages a runner on its way then shows as
  `Failed · superseded` on the CI page, and through what the damage itself
  trips: the runner, disk and pool faults, which do not depend on any job.
- A job that starts after its pull request moved on is dismissed however it
  fails, also when what failed was the runner under it (no disk, no network,
  a lost runner) and not the job. Those failures are left to the same runner,
  disk and pool faults, and to the next job that is not superseded.

**Waiting for the answer.** The answer takes a minute or so. While it is on its
way the failure is not filed: for at most five minutes after the job ended, and
only when the last round of questions went through and is no more than ten
minutes old. A question GitHub did not answer stops every failure from waiting
for the five minutes after it was last asked, and is asked again, after one
more minute each time and eight times in all (a round that asked nothing for
lack of requests is not counted). So while GitHub cannot be asked, failures are
filed at once; if the answer comes after all, the case is closed as
`superseded_run`. (Such a case opens no incident when it ends within triage's
three minutes.) A question whose job is more than a day old is over, answered
or not. The web process logs one line when failures stop waiting and one when
they wait again, both beginning `ci superseded:`.

**What it costs.** A failed job takes two requests when its pull request still
stands for the run (shared by the failed jobs of that run), and up to five when
it does not. A round, once a minute, makes at most twenty, newest job first,
and ends at the third question GitHub fails to answer; what is left waits for
the next round. The questions stop while fewer than 1,000 requests are left
this hour: the job timings and the queue poll go on until 200 are left. The
jobs of a run are listed once in a minute, for these questions and the timings
together. The answers are kept with the job timings in `data/ci/github.json`
(`superseded`, by job; an entry with `error` is a question GitHub did not
answer) for two days; the incident sidecar reads them there and asks GitHub
nothing.

On the CI page such a job reads `Failed · superseded` for signed-in members,
with the pull request and the time in its tooltip. It still counts as a failed
job there.

Console GitHub login sessions last seven days from sign-in (both the server session and browser cookie). Existing sessions keep their original expiry; sign in again to receive the new lifetime.

After a console deployment, verify retained capabilities as well as legacy APIs:

```sh
node scripts/check-console-features.mjs https://status.testnet.networks.dash.org
node scripts/check-legacy-api.mjs https://status.testnet.networks.dash.org 82
```

The feature gate checks Remediation, website monitoring, CI queue APIs and their frontend navigation. A passing `/api/health` alone must not certify a console rollout. Preserve deployed integrations when updating the separately built network executor.

For an executor/agent promotion, also run `scripts/check-rollout-backend.mjs`
inside **both candidate images** (mount the script read-only if it is not baked
in). It checks the actual agent validator, plan binding, and both CLI planning
commands without network access. Run the `requested concurrency` integration
test in `agent/agent.test.js` against the candidate agent modules as well.
Check retained features against the last verified complete release, not just the
currently deployed image: on 2026-11-17 a regressed agent silently dropped a
saved `concurrency: 3` request while the restored web correctly displayed it.
Retain the merged engine's Platform protocol compatibility fixes. Do not replace
an active operation's pinned executable/plan; promote only after the agent is
idle and recheck its queue and child processes at cutover.
