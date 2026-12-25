# Triage

Monitoring (`server/incidents.js`, the `incidents` sidecar) keeps one issue per failing check. Triage (`server/triage.js`, in the web process) sorts the open ones by whether anybody needs to hear about them, and wakes a worker for what is new.

## Piles

| Pile | What is in it |
|---|---|
| Known | Somebody filed it with a reason. It is being lived with. |
| Expected | It follows from something known: a known entry covers it. |
| Held | A recognised operation is in progress on its network or host. |
| Muted | Muted by remediation policy. Listed for administrators; opens no incident and wakes nobody. |
| Review | Informational. Nothing to repair. |
| New | None of the above. |

An issue of a CI host excluded from remediation (`settings.remediation.excludedCiHosts`) is in no pile.

What is new is grouped into **incidents**: one per network, CI host, repository queue, failing job, AWS resource or website. Data transfer out above its baseline (`aws_egress`, `INCIDENTS.md`) is one incident for each network and region, titled `Data transfer out: <network> (<region>)`; it is governed by `aws:egress`, and filing it "and whatever else it causes" names nothing more. **The same CloudWatch alarm on several resources is one incident** (`alarmFamily` in `server/triage.js`): alarms of one region whose names are the same but for a number standing alone in them, such as `testnet-hp-masternode-13-diskspace-monitoring` and `…-19-…`, shown as `testnet-hp-masternode-#-diskspace-monitoring`. What trips one is as a rule close on its siblings, so whoever looks is to look at all of them, and a sibling that trips later joins the open incident and its thread (a new revision) and opens no incident of its own. Filing such an incident "and whatever else it causes" names the whole family, so the next sibling follows from the entry. The family's pattern has `*` where the number is, and `*` is any text: it also names an alarm with more words in that place (`testnet-hp-masternode-13-root-diskspace-monitoring`). For that reason a family whose number is at the start or the end of the name (`testnet-seed-1`) has no pattern and cannot be widened: file it alarm by alarm, or with patterns written out. Names alone decide what a family is, so two alarms named alike but for a number are one incident even when they measure different things. The policy is still asked for each alarm (`aws:alarm:<name>`): the incident is repaired only when every alarm it has now may be, and a muted alarm that was never part of it neither keeps it open nor ends it. One of its own alarms that is muted while it is on ends the incident as muted once nothing else of it is open, as with any incident; where the number is all that tells one kind of host from another (`testnet-1-disk`), the family's pattern names the other kinds too. An alarm with no such number in its name is an incident by itself, as before. Nothing saved is converted: an alarm's incident that is open under its old key when this release starts ends after its quiet hour, and its alarm opens the family's incident, which is announced as new. An incident opens once, however many faults join it. Its **revision** goes up when it becomes worse than it has been, or when something else fails in the same place (another host or check of that network; the same job failing or waiting again is the same thing). It ends when monitoring has seen none of its faults for an hour, or at once when what was new in it is filed as known. While a change in progress holds faults of an incident and none of it is new, the incident waits as it is: it is neither over nor revised, and no quiet hour runs. Its held faults are listed with it (`held`, beside `issues`), and filing the incident files them too, so whoever looked at it while it was open can still say "known" after the hold began. A held fault is filed at no more than the level it had when it last counted (the incident keeps that for each of its faults): what it reads while the change runs has not been looked at by anybody. One that reads above that stays held, marked `filed`, and is not filed a second time; when the hold ends it is known or new again by what it reads then. A fault that was filed long ago and reads above its ceiling while its host restarts is no part of what the incident has now: it neither keeps the incident open nor ends it. At most 500 incidents are open at once; what would open more is counted (`unopened`) until there is room.

A **known entry** is a reason and a list of patterns. A pattern names issues by domain, scope, target and code (`*` for any run of characters), optionally by CI job name, and has a severity ceiling: the same fault grown worse than it was when filed is new again. A pattern must name a scope or a target at least in part, or one code written out, so a whole domain cannot be filed away in one line. An entry lapses when nothing has matched it for a day, unless it is kept ("keep after it recovers"). An end date removes it on that date, kept or not.

**A fault counts once it has lasted.** A new issue becomes part of an incident only when monitoring has seen it for three minutes without a break (`TRIAGE_SETTLE_SECONDS`, default 180: three looks), and a higher severity counts only once it has held that long. A probe that fails for one sample, or a host that reads critical for one, opens nothing, revises nothing and wakes nobody. Such issues are counted apart (`counts.settling`) and listed nowhere. A fault that belongs to an open incident and comes back needs no second wait.

Nothing moves while monitoring is stale: no incident opens, ends or wakes anybody on an old list.

## The worker

A new incident, or a new revision of one, wakes the triage worker through a wake hook with source `console` (`deploy/WAKE-HOOKS.md`). The worker is woken once for each revision, across restarts of the console. Its name is `TRIAGE_HOOK`, by default `remediation`:

```json
"remediation": { "source": "console", "listeners": { "<listener id>": "<sha256 of its token>" } }
```

A console hook has no secret file and takes nothing from outside. With no such hook configured nothing is woken, and the worker finds the incident on its own timer.

The worker reads and writes with a token of its own, kept on the status host as a digest in `TRIAGE_WORKERS_FILE`:

```json
{ "schemaVersion": 1, "workers": { "infraclaw": "<sha256 of its token, hex>" } }
```

The token is 32 to 128 characters of `A-Z a-z 0-9 _ -` and must not begin with `dst_` (that prefix is a console API token). It reaches the routes below and nothing else on the console: the triage routes, the data transfer report in full (`GET /api/aws/egress`: the peers and instances there are what the evidence of an `aws_egress` fault is taken from), and the block list, which it reads and may add to and can never take from.

| Route | Who | What |
|---|---|---|
| `GET /api/remediation/triage` | anyone | Administrators and the worker get incidents with evidence, known entries with reasons, and reports, from a fresh look. Everyone else gets counts by network and area, from the last look and kept for a few seconds: such a request sorts nothing, writes nothing and wakes nobody. |
| `PUT /api/remediation/incidents/<id>` | worker, administrator | What was done: `{ "state": "working" \| "fixed" \| "needs_you" \| "noted", "summary", "slack": { "channel", "ts" }, "thread", "revision" }`. `revision` is the one the incident was read at. Slack and thread are kept once given. The answer is `{ "ledger", "revision" }`: when the incident's `revision` is above the ledger's, it moved on while the worker was busy, and the worker looks again. |
| `POST /api/remediation/known` | worker, administrator | File as known: `{ "incident": "<id>", "reason", "wide", "standing", "until" }`, or `{ "match": [patterns], "covers": [patterns], "reason" }`. |
| `PATCH /api/remediation/known/<id>` | worker, administrator | "This follows from that": `{ "incident": "<id>" }` or `{ "covers": [patterns] }` puts more under an entry as expected. `reason` and `standing` can be changed by an administrator, and by the worker on entries it filed. The entry keeps who filed it and records who changed it last. |
| `DELETE /api/remediation/known/<id>` | administrator, admin API token | Remove an entry. The worker can file a thing away and cannot bring one back. An admin API token can, so that an entry filed while nothing could be repaired does not wait for a browser session once repair is on: of the entries and reports it is the one write a token makes (the switch and the policy, below, are the others it has here). |
| `GET /api/aws/egress` | anyone | Data transfer out per network and region. Administrators, the incident reader and the worker also get the instances that send the most and the peers, each marked `candidate` and `blocked` or not. |
| `GET /api/aws/blocks` | anyone | The block list (`INCIDENTS.md`, "The block list"). Administrators, the incident reader and the worker get the blocks (address, since, until, by whom, why, for which incident, on how many of the tagged network ACLs in effect) and what the agent's last pass found: errors, regions it could not read (`unread`), denies that are in place and not on the list (`unowned`), which the console never removes, and ACLs that hold denies of the list and lost their tag (`untagged`), which it can see and cannot change. Everyone else gets `{ "count" }`. |
| `POST /api/aws/blocks` | worker, administrator, admin API token | Block an address at the network ACLs. The worker sends `{ "address", "incident", "reason" }` and nothing else, and is answered 201 only when all of these hold; each has its own refusal, asked in this order: the address is not the one the request itself comes from (409); `aws.neverBlock` in the settings is not empty, so somebody has said which outside addresses are ours (409); no administrator unblocked this address in the last 30 days (409, "lifted by an administrator on <date>"); fewer than 3 of the worker's own blocks are in force (409, "the worker's three blocks are in use; an administrator has to look"); the data transfer report is at most 45 minutes old (409); the address is a `candidate` in it (403); monitoring is not stale (409); `incident` is an open incident with an `aws_egress` fault whose evidence names that address (403); that incident's `fixing` is `on` (403: `aws:egress` set to `repair` by name, and the master switch on); the `share` that fault's evidence gives the peer is 0.2 or more (403: at the rate it is taking now it would explain a fifth of the rise of that network in that region) and its `takenBytes` there are 5 GB or more (403: the nodes that measure it have really sent it that much); and the guard rails allow the address (409). An incident is one network in one region and its evidence has that region's figures: name the incident of the region the rise is in. A 409 for the never-block list, an administrator's unblock or the three blocks is not a thing to retry: say in the report that an administrator has to look. **`share` is a comparison of a rate with a rise, not proof**: a node on a fast first sync from several of our nodes passes it in its first hour (`INCIDENTS.md`, "What `share` does and does not establish"); say in the report what the peer was, so that an administrator can unblock it. Its blocks last 7 days: `days` from the worker is refused (400). An administrator sends `{ "address", "reason", "days" }` (`days` 1 to 365, 30 when left out, `null` for kept until removed), needs no candidate, no incident and no never-block list, and is held to the guard rails and to the refusal of the address the request itself comes from (409). |
| `DELETE /api/aws/blocks/<address>` | administrator, admin API token | Unblock. **The worker can block and cannot unblock** (403), for the reason it cannot remove a known entry: it can cut an address off, and it cannot quietly let one back in. |

A candidate is blocked once. After that the evidence of the fault and `GET /api/aws/egress` mark the peer `blocked: true`, and a blocked address is no reason to act again: if the transfer does not come down, that is for a person. What the worker blocked is on record as its own (`by: { "worker": "<id>" }`, with the incident), on the AWS page and in the log (`aws-block-added`).

Each incident carries its own `fixing` (`on` or `off`) and `policy` (`key`, `configured`, `effective`, `source`), resolved from `data/remediation-control.json`: that is what the worker goes by. `master` is the administrator's switch on the Remediation page. `fixing` at the top of the answer is for a worker that knows no policy and applies one value to every incident: it is `on` only when the master switch is on and every incident of that answer may be repaired (with no incident open, it is the switch). The console does not enforce any of this: the worker reads it and keeps to it.

An incident's `fixing` is `on` when every fault it has now may be repaired, and its network has no row for a single node ("One node of a network", below: such an incident carries `apart`, and `apart.fixing` is what a worker that reads it goes by). When its last fault has cleared, the policy is asked about the faults it had last (the worker closes a repaired incident after the fault is gone), as the policy and the switch are at that moment: a target set to `observe` in the meantime reads `off` at once. The worker's closing message goes by what it told the agent when the thread started.

Without an account the answer shows nothing of the policy: no `master`, no `muted` list or count, and a muted fault is counted, and waits to count, as if nothing were muted. `fixing` is the switch there, as it always was.

Each target can be set to one of three modes (inheriting from its parent category or area default unless overridden):

- **`mute`**: faults land in the `muted` pile — visible on the page, but no incident opens and nobody is woken or announced in Slack.
- **`observe`**: faults open incidents, wake the worker, and are diagnosed read-only (`incident.fixing: "off"`).
- **`repair`**: faults open incidents and allow repair (`incident.fixing: "on"`) when the master switch is also `on`. Flipping the master switch off pauses every `repair` target back to `observe` without losing per-target settings or unmuting muted targets.

Targets cover individual networks (`network:<name>`, including `mainnet`, `testnet`, and each devnet, plus separate `network` and `devnet` defaults), one node of a network (`network:<name>:node:<node>`, `mute` or `observe` only: "One node of a network", below), CI (`ci:host`, `ci:host:<id>`, `ci:queue`, `ci:queue:<owner/repo>`, `ci:job`, `ci:job:<owner/repo>`), AWS (`aws:alarm`, `aws:alarm:<name>`, `aws:health`, `aws:egress`, `aws:idle`, `aws:monitor`), websites (`website:pages`, `website:<host>`, `website:monitor`), and release tasks (`maintenance:platform`, `maintenance:core`, `maintenance:tenderdash`). A key must be one that something can carry: a network's name, a node's name and a CI host's id are lower case as the console has them, so `network:Mainnet` is refused, not saved as a setting that never matches.

Six rules on top of "the most specific setting wins":

- **Mainnet never inherits repair.** A network of chain type mainnet is repaired only when `network:<its name>` itself says `repair`. A default that says `repair` reads as `observe` for it. It inherits `mute` and `observe` like any other.
- **Data transfer out never inherits repair either.** Repairing it means cutting somebody off, so a fault of `aws:egress` is repaired only when `aws:egress` itself says `repair`. An AWS default that says `repair` reads as `observe` for it, and the Remediation page shows it so. It inherits `mute` and `observe` like any other.
- **A fault code the policy does not know goes by its area's default** (`ci`, `aws`, `website`), not by a sub-target: nobody chose for it. `KNOWN_CODES` in `server/remediation-control.js` lists the codes that have a place, and a test fails when monitoring gains one that has none.
- **What was said of one CI host or one website by name also holds for whatever else happens there, when it is stricter.** A failing job is governed by `ci:job` and its repository, but on a host set to `mute` or `observe` by name (`ci:host:<id>`) it is muted or looked at only. **A job that fails on one of our hosts is also held to Observe when the row for all hosts (`ci:host`) is set to `observe` or `mute`, unless that host is set to `repair` by name; a job that ran on GitHub's own runners is not.** (That row is about faults of hosts, so muting it does not mute the jobs: they are looked at.)
- **What was said of one node of a network holds for that node's own faults, when it is stricter.** The row of a node (`network:<name>:node:<node>`) is `mute` or `observe` and takes away from what its network's row allows; it never adds, so `repair` is refused there. The node's faults are kept apart from the rest of the network's incident, which is repaired as the network's row says ("One node of a network", below).
- **Muting does not end an incident under a running agent thread.** While the worker's last report on it is `working`, a muted incident stays open (with `fixing: "off"`) and ends as muted when the worker reports what came of it, or 90 minutes after that report at the latest (`THREAD_WAIT_MS`: the worker gives a thread 45 minutes and needs up to two more looks to believe its end; one that has not reported by then has lost track). Unmuted while it waits, it goes on as the same incident; unmuted after it has ended, the fault is a new incident, announced and looked at. In every other state it ends as muted at once. An incident is never recorded as recovered while a fault of it is there and muted. A muted fault keeps its clock, so one that is unmuted after three minutes counts at once.

The switch and policy live in `data/remediation-control.json` and nothing else: `POST /api/remediation/dispatch` with `{ "enabled": true | false }` toggles the master switch, `PATCH /api/remediation/policy` merges `defaults`, `targets` and `until` (the end time of a node's row) into the policy (pass `null` to clear an override back to inherit), and `PUT /api/remediation/policy` replaces the policy with what is sent. Both take `enabled` or `dispatch` for the switch as well; an unknown field, or the two disagreeing, is refused. All three take an administrator: a signed-in session with its CSRF token, or an admin API token (an operator's or viewer's token and the triage worker's own token are refused). A change is logged with the account and, when it came through a token, the token's id, and the file keeps that id as `updatedVia` until the next change. A missing or damaged file is off and observe-only.

A policy somebody edited by hand with an entry that cannot be read (a misspelt key, a mode that is none) allows no repair: the switch reads off and cannot be put on by any route (the switch's own, or `enabled`/`dispatch` in a policy request), the entries that are valid stay in force (a mute is not lost to a typing error beside it), and the page names the entries. Saving the policy drops them, says which in the answer (`dropped`) and in the log, and the switch can be put on again.

### One node of a network

A network's row is about the whole network. One node of it can have a row of its own, `network:<network>:node:<node>`, with the node's name as the console has it (`network:testnet:node:hp-masternode-2`): for a node somebody is testing on, which the agent is to leave alone while the rest of the network is repaired as usual. It is set on the Remediation page under its network, or through the policy routes by whoever may set any other row.

- **It takes away and adds nothing.** The row is `mute` or `observe`. `repair` is refused: a node is repaired by its network's row and by nothing else. It holds for the node's own faults (`host_health` with that node as target) when it is stricter than what the network's row says. An endpoint, the collector and discovery are nobody's node and go by the network. `null` clears it ("Inherit" on the page).
- **`observe`: the node's faults are looked at and never repaired.** They are part of the network's incident like any other fault: announced with it, a revision when one is new there or grows worse, filed with it as known. Each is marked `apart: true`. A fault on that node alone is an incident with nothing in it to repair.
- **`mute`: the node's faults open nothing.** They are in the muted pile. A muted node neither ends its network's incident nor keeps it open: the incident goes on with its other faults and recovers with its quiet hour when they clear, and a muted fault that reads worse revises nothing. A fault that was part of an open incident when its node was muted ends that incident as muted once nothing else of it is open, as with an alarm of a family.
- **The rest of the incident is repaired as the network's row says.** An incident of a network that has such rows carries `apart`: `{ "fixing": "on" | "off", "nodes": [{ "key", "node", "mode", "until", "faults" }] }`. `apart.fixing` is what the policy says of the faults that are not such a node's (`off` when there is none), and `nodes` are all the nodes of that network with a row, with a fault now (`faults`) or without. A worker that reads it repairs the rest and changes nothing on those nodes, also where its repair goes over sibling hosts in search of the same cause.
- **`fixing` of such an incident is `off`** for as long as its network has a row for a node. `fixing` is for a worker that does not know of these rows: told `on`, it would repair the network and that node with it. Such a worker looks and repairs nothing there, as if the network were on `observe`, and the one value at the top of the answer is `off` while such an incident is open.
- **`apart` at the top of the answer** lists every node that has a row, of every network: `[{ "key", "network", "node", "mode", "until" }]`. It is there whatever is open, for whatever the worker repairs: the disk alarms of the evonodes are an incident of AWS alarms and not of their network, and the policy does not know which node an alarm is about (an alarm has a row by its own name, `aws:alarm:<name>`).
- **An end time.** `until` gives the row of a node a time from which it is not in force: `PATCH /api/remediation/policy` with `{ "targets": { "<key>": "observe" }, "until": { "<key>": "2027-01-01T12:00:00Z" } }`. It is a time within the next year; `null` takes it away; it stays when the row's mode is changed and goes when the row is cleared. Nothing runs at that time: the policy is read with the clock on every look, as a known entry's date is. From then on the node goes by its network's row, a fault of it that was muted counts at once, the log has `remediation-row-ended` once, and `control.expired` names the row until the next change of the policy or the switch writes the file without it.
- **A known entry is asked first,** as for every fault: what is filed as known is known whatever its node's row says.

A network with no such row is as it was: its incidents carry no `apart`, and their `fixing` is what the policy says of their faults.

"Fixed" is the worker's claim. Only monitoring ends an incident.

## Files

All under the data directory, written by the web process only.

| File | What |
|---|---|
| `remediation-control.json` | The master switch and per-target policy: `seq` (a counter of changes), `master` (the switch, `on` or `off`; left out when it says the same as `dispatch`), `dispatch` (what the release before per-target policy reads as its switch: see "Rolling back"), `updatedAt`, `updatedBy`, optional `policy` (`defaults`, `targets`, and `until` when the row of a node has an end time), and `clearSeq`, which is unused and kept so that the release before the receiver was retired can still read the file. A file without `master` is that earlier release's, and its `dispatch` is the switch. |
| `remediation-known.json` | The known entries. |
| `remediation-triage.json` | Open incidents with the worker's reports, those ended in the last week, and which ones the worker has been woken for. |

## Deploying the per-target policy

The worker first, then the console.

1. **The worker** (`triage_worker.py` on its host, and the worker VM's bridge and rules). A worker that reads each incident's own `fixing` works with a console that does not send one: it falls back to the value at the top.
2. **The console.** Until the worker is the new one, an old worker goes by the value at the top, which is `on` only when every open incident may be repaired: it can be held back from a repair it was allowed, never sent into one it was not.

Nothing changes at the cutover by itself: the file of the release before (`dispatch: "off"`, no policy) reads as the switch off and every target `observe`. A file that release left at `dispatch: "on"` reads as the switch on with nothing set to `repair`, so nothing is repaired until a target is.

## Deploying the rows for single nodes

The console first. That order is safe by itself, and the rows do no more than `observe` for their whole network until the worker reads `apart`.

1. **The console.** With no row for a node set, nothing changes. With one set, a worker that does not read `apart` is told `fixing: "off"` for every incident of that network: it looks and repairs nothing there, the node included.
2. **The worker.** It goes by `apart.fixing` where an incident has `apart`, and tells the agent the nodes of `apart` at the top of the answer as nodes to change nothing on. From then on the rest of such a network is repaired.

Going back to the release before these rows: to it the row of a node is an entry that cannot be read (`targets.network:<name>:node:<node>`, and `until`). It reads the switch as off and repairs nothing, names the entries on the page, and drops them when the policy is saved there; after that the node is not set apart any more. Clear such rows before going back if repair is to go on.

## Rolling back

The release before per-target policy reads `dispatch` and nothing else: `on` means "repair every incident" to it, and it knows no mute. So this release writes `dispatch: "on"` only when the policy says exactly that (every default and every override `repair`, and every network of chain type mainnet by its own name), and `off` otherwise, with the real switch in `master`. After a rollback:

- nothing is repaired that the policy did not allow: the old release reads `off` unless everything was set to `repair`;
- **muted targets are not muted any more**: their faults open incidents and are announced. If that matters, file them as known first;
- the policy stays in the file as long as nobody uses the switch on the old release. One click there writes the file without `master` and `policy`, and they are gone when this release comes back.

Rolling forward again needs nothing: a file with `master` is read as before, and one the old release rewrote reads as its switch with no policy.
