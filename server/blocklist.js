// The block list's store. The web process is its only writer; the agent reads
// it and applies it to the network ACLs (agent/aws-blocklist.js), and writes
// what it found beside it (blocklist-state.json). What may be on the list is
// decided in shared/blocklist.js; who may put it there, in server/web.js.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { activeBlocks, addressesInPlace, blockRefusal, cleanReason, placed, readBlocklist, readBlockState, stateErrors, DEFAULT_DAYS, MAX_BLOCKS, MAX_DAYS, MAX_REASON } from '../shared/blocklist.js';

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
    const list = load();
    if (!list && existsSync(path)) throw refusal(409, 'the block list file cannot be read; repair or remove it first');
    // Blocks that have run out are dropped whenever the list is written.
    return { seq: list?.seq || 0, blocks: activeBlocks(list, clock()) };
  };
  const save = (seq, blocks) => writeAtomic(path, JSON.stringify({ schemaVersion: 1, seq: seq + 1, updatedAt: iso(clock()), blocks }), 0o600);

  // `days`: undefined for the default, null for "until removed". `context`: the inventory and the never-block list, for the guard rails.
  function add({ address, reason, days, incident = null, by }, context) {
    if (typeof address !== 'string' || !address.trim() || address.length > 64) throw refusal(400, 'address is one IPv4 address');
    const why = cleanReason(reason);
    if (why.length < 3 || why.length > MAX_REASON) throw refusal(400, `a reason of 3 to ${MAX_REASON} characters is needed: why this address is blocked`);
    if (days !== undefined && days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) throw refusal(400, `days is 1 to ${MAX_DAYS}, or null for a block kept until it is removed`);
    const { seq, blocks } = forWriting(), now = clock();
    const refused = blockRefusal(address.trim(), { blocks, ...context, now });
    if (refused) throw refusal(409, `Not blocked: ${refused}`);
    const block = { address: address.trim(), addedAt: iso(now), by, reason: why, incident, expiresAt: days === null ? null : iso(now + (days ?? DEFAULT_DAYS) * 86400_000) };
    save(seq, [...blocks, block]);
    return block;
  }
  function remove(address) {
    const { seq, blocks } = forWriting();
    if (!blocks.some((b) => b.address === address)) throw refusal(404, 'This address is not blocked');
    save(seq, blocks.filter((b) => b.address !== address));
  }

  // Everybody: how many addresses are blocked. `full` (an administrator, the
  // incident reader, the triage worker): which, by whom and why, and what the
  // agent found at the network ACLs on its last pass.
  function view({ full = false } = {}) {
    const now = clock(), list = load(), blocks = activeBlocks(list, now);
    if (!full) return { public: true, count: blocks.length };
    const state = readBlockState(readJSON(statePath)), age = state ? now - Date.parse(state.at) : null;
    // Addresses the last pass still saw denied although they are not on the list: an unblock that is not applied yet.
    const wanted = new Set(blocks.map((b) => b.address)), lingering = [...addressesInPlace(state)].filter((a) => !wanted.has(a)).sort();
    return { public: false, count: blocks.length, max: MAX_BLOCKS, seq: list?.seq ?? null, updatedAt: list?.updatedAt ?? null,
      blocks: blocks.map((b) => ({ ...b, ...placed(state, b.address) })),
      applied: state ? { at: state.at, seq: state.seq, current: state.seq === list?.seq, stale: age > STATE_STALE_MS || age < -60_000, acls: placed(state, '').acls,
        errors: stateErrors(state), refused: state.refused, foreign: state.regions.reduce((n, r) => n + r.acls.reduce((m, a) => m + a.foreign.length, 0), 0), lingering } : null };
  }
  return { add, remove, view, active, blocked: () => new Set(active().map((b) => b.address)) };
}
