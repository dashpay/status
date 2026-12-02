// The block list's store. The web process is its only writer; the agent reads
// it and applies it to the network ACLs (agent/aws-blocklist.js), and writes
// what it found beside it (blocklist-state.json). What may be on the list is
// decided in shared/blocklist.js; who may put it there, in server/web.js.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { activeBlocks, addressesInPlace, blockRefusal, cleanReason, placed, readBlocklist, readBlockState, stateErrors, unownedDenies, untaggedAcls, DEFAULT_DAYS, LIFTED_KEEP_MS, LIFTED_MAX, MAX_BLOCKS, MAX_DAYS, MAX_REASON, WORKER } from '../shared/blocklist.js';

// The agent makes a pass every ten minutes, and at once when the list changed.
export const STATE_STALE_MS = 30 * 60_000;
export const refusal = (status, message) => Object.assign(new Error(message), { status });
const iso = (ms) => new Date(ms).toISOString();

export function createBlocklist({ dataDir, clock = Date.now }) {
  const path = join(dataDir, 'aws', 'blocklist.json'), statePath = join(dataDir, 'aws', 'blocklist-state.json');
  const load = () => readBlocklist(readJSON(path));
  const active = () => activeBlocks(load(), clock());
  // A file that is there and is no list is not written over: it may hold blocks, and the agent would lift them.
  const forWriting = () => {
    const list = load(), now = clock();
    if (!list && existsSync(path)) throw refusal(409, 'the block list file cannot be read; repair or remove it first');
    // A block that has run out is dropped whenever the list is written, and goes on record as
    // lifted: that record is what tells the agent the deny is the console's to remove. It is
    // dated when the block ran out, not when this was noticed: the agent applies a lift once, and
    // knows this one as the lift it applied when the time ran out (shared/blocklist.js, lifts).
    const blocks = activeBlocks(list, now), kept = new Set(blocks.map((b) => b.address));
    const ran = (list?.blocks || []).filter((b) => !kept.has(b.address)).map((b) => ({ address: b.address, at: b.expiresAt, by: { expiry: true } }));
    return { seq: list?.seq || 0, blocks, lifted: [...ran, ...(list?.lifted || [])] };
  };
  // What was lifted is kept for 90 days, the newest 200, and never for an address that is blocked again.
  const save = (seq, blocks, lifted) => {
    const now = clock(), on = new Set(blocks.map((b) => b.address)), once = new Set();
    const record = lifted.filter((l) => !on.has(l.address) && now - Date.parse(l.at) <= LIFTED_KEEP_MS).sort((a, b) => b.at.localeCompare(a.at)).filter((l) => !once.has(l.address) && once.add(l.address)).slice(0, LIFTED_MAX);
    writeAtomic(path, JSON.stringify({ schemaVersion: 1, seq: seq + 1, updatedAt: iso(now), blocks, lifted: record }), 0o600);
  };

  // `days`: undefined for the default, null for "until removed". `context`: the inventory and the never-block list, for the guard rails.
  function add({ address, reason, days, incident = null, by }, context) {
    if (typeof address !== 'string' || !address.trim() || address.length > 64) throw refusal(400, 'address is one IPv4 address');
    const why = cleanReason(reason);
    if (why.length < 3 || why.length > MAX_REASON) throw refusal(400, `a reason of 3 to ${MAX_REASON} characters is needed: why this address is blocked`);
    if (days !== undefined && days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) throw refusal(400, `days is 1 to ${MAX_DAYS}, or null for a block kept until it is removed`);
    const { seq, blocks, lifted } = forWriting(), now = clock();
    const refused = blockRefusal(address.trim(), { blocks, ...context, now });
    if (refused) throw refusal(409, `Not blocked: ${refused}`);
    const block = { address: address.trim(), addedAt: iso(now), by, reason: why, incident, expiresAt: days === null ? null : iso(now + (days ?? DEFAULT_DAYS) * 86400_000) };
    save(seq, [...blocks, block], lifted);
    return block;
  }
  // `by`: the account that unblocks.
  function remove(address, by) {
    const { seq, blocks, lifted } = forWriting();
    if (!blocks.some((b) => b.address === address)) throw refusal(404, 'This address is not blocked');
    save(seq, blocks.filter((b) => b.address !== address), [{ address, at: iso(clock()), by }, ...lifted]);
  }
  // When an administrator last unblocked this address, if that was within the time such an unblock holds against the worker.
  const liftedByAdministrator = (address) => {
    const lift = (load()?.lifted || []).find((l) => l.address === address && Number.isSafeInteger(l.by.id));
    return lift && clock() - Date.parse(lift.at) <= WORKER.liftHoldsMs ? lift.at : null;
  };

  // Everybody: how many addresses are blocked. `full` (an administrator, the
  // incident reader, the triage worker): which, by whom and why, and what the
  // agent found at the network ACLs on its last pass.
  function view({ full = false } = {}) {
    const now = clock(), list = load(), blocks = activeBlocks(list, now);
    if (!full) return { public: true, count: blocks.length };
    const state = readBlockState(readJSON(statePath)), age = state ? now - Date.parse(state.at) : null;
    // Addresses the last pass still had on record as denied although they are not on the list: an unblock that is not applied yet.
    const wanted = new Set(blocks.map((b) => b.address)), lingering = [...addressesInPlace(state)].filter((a) => !wanted.has(a)).sort();
    return { public: false, count: blocks.length, max: MAX_BLOCKS, seq: list?.seq ?? null, updatedAt: list?.updatedAt ?? null,
      blocks: blocks.map((b) => ({ ...b, ...placed(state, b.address) })),
      applied: state ? { at: state.at, seq: state.seq, current: state.seq === list?.seq, stale: age > STATE_STALE_MS || age < -60_000, acls: placed(state, '').acls,
        errors: stateErrors(state), refused: state.refused, foreign: state.regions.reduce((n, r) => n + r.acls.reduce((m, a) => m + a.foreign.length, 0), 0), lingering,
        // Regions the last pass could not read (what is shown of them is from the pass before), denies in place that the list has
        // no record of, and ACLs that hold denies of the list and have lost the tag: the console can see those and not change them.
        unread: state.regions.filter((r) => !r.read).map((r) => r.region), unowned: unownedDenies(state).slice(0, 100), untagged: untaggedAcls(state).slice(0, 100) } : null };
  }
  return { add, remove, view, active, liftedByAdministrator, blocked: () => new Set(active().map((b) => b.address)),
    byWorker: () => active().filter((b) => typeof b.by.worker === 'string').length };
}
