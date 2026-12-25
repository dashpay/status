// Who may read a devnet's private keys, and which of them a request asks for.
// Shared by the web process and the key service, so both decide the same way.
import { memberOf, operatorFor } from './settings.js';

export const NODE_KEYS = ['voting', 'owner', 'collateral', 'operator', 'platformNode'];
export const NETWORK_KEYS = ['spork', 'payout', 'faucet'];
export const KEY_KINDS = [...NODE_KEYS, ...NETWORK_KEYS];

// A signed-in operator of the network, or an API token with `devnetKeys` whose
// networks include it. Every admin token has it (server/api-tokens.js); another
// role has it when it was issued so, and a `viewer` token can then read keys and
// change nothing. The token's account must still be an operator there.
export function devnetKeysFor(settings, user, network) {
  if (!user?.grant) return operatorFor(settings, user, network);
  return user.grant.devnetKeys === true && memberOf(settings, user, network) && operatorFor(settings, { id: user.id }, network);
}

// { keys, nodes }, each null for "all". Throws a message fit for the caller.
export function keySelection(body) {
  const list = (value, name, ok) => {
    if (value === undefined || value === null) return null; // null: this function's own answer, checked again by the key service
    if (!Array.isArray(value) || !value.length || value.length > 100 || !value.every((v) => typeof v === 'string' && ok(v))) throw new Error(name);
    return [...new Set(value)];
  };
  return {
    keys: list(body?.keys, `keys: a list of ${KEY_KINDS.join(', ')}; leave it out for all`, (k) => KEY_KINDS.includes(k)),
    nodes: list(body?.nodes, 'nodes: a list of validator names such as validators-001; leave it out for all', (n) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(n)),
  };
}
