# Platform reset: initial protocol version

On `/n/<devnet>/reset`, **Initial Platform version (PV)** selects the initial
protocol version for the new Platform genesis. It is independent of the Drive,
DAPI and Tenderdash image tags; choose images supporting the requested PV.
Blank preserves the installed genesis PV (which can differ from current
consensus PV after protocol activation).

The API accepts `options.genesisProtocolVersion`, an optional integer in
`1..4294967295`. This applies to native dashnet and imported dashmate devnets,
including imported Tenderdash seeds. Preparation renders the choice without
wiping; review shows previous and selected genesis PV. Confirmation remains
required before the existing reset executor runs.

Two more options exist in the API only, for dashnet devnets, to test witness
pruning without waiting for 100,000 blocks:

- `options.witnessRetention` (blocks, `1..1000000`) starts the chain from a full
  consensus version 3 genesis: every consensus parameter of a PV 16 devnet as
  Drive would install it, with this `block.witness_retention`. It needs PV 16 or
  later. Drive ignores a retention in a genesis that does not state all of them.
  Verification compares what the running chain answers at `/consensus_params`.
- `options.sidecarPruning` (a list of validator names) turns Tenderdash's
  `sidecar-pruning` on for those validators and off for the others, with
  `sidecar-retention` 0: they keep the chain's retention window. An empty list
  turns it off everywhere.

```
{"action":"platform-reset","images":{"drive":"dashpay/drive:5.2.0-dev.2"},
 "options":{"genesisProtocolVersion":16,"witnessRetention":500,"sidecarPruning":["validators-013"]}}
```

Both are kept by a later reset that does not name them and by dashnet's
upgrades. Such a chain cannot be reset to a PV below 16; preparation says so.
A retention of 100000 gives the ordinary behaviour back.

The only admitted genesis deltas are the reviewed ChainLock anchor, explicit
PV (`consensus_params.version.app_version`) and, with `witnessRetention`, the
complete consensus parameters named above. Core, node keys and all other
genesis fields retain their existing preservation checks. Native transition
identity binds PV, and verified reset receipts update Connect's initial PV.
Original deployment plans and pinned executors stay immutable.

Focused checks:

```
node --test agent/reset-native.test.js agent/reset-journal.test.js agent/devnet-config.test.js agent/agent.test.js
python3 -m unittest agent/test_reset_dashnet.py agent/test_reset_pv.py
npm run build
node scripts/browser-reset-pv-check.mjs
```

Browser checks need the environment's cached Chromium dependencies. They use
local fixtures and submit to the real web handler; no cloud reset runs.
