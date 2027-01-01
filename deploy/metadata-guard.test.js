import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');

test('the metadata guard names the bridge that only the agent is on', () => {
  const compose = read('./compose.yml');
  const bridge = compose.match(/com\.docker\.network\.bridge\.name: (\S+)/)?.[1];
  assert.ok(bridge && bridge.length <= 15, 'an interface name has at most 15 characters');
  assert.equal(read('./metadata-guard.sh').match(/^bridge=(\S+)/m)?.[1], bridge);
  const agent = compose.slice(compose.indexOf('\n  agent:\n'), compose.indexOf('\nnetworks:\n'));
  assert.match(agent, /\n {4}networks: \[agent\]\n/);
  const uses = readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('compose.yml'))
    .flatMap(f => read(`./${f}`).match(/^ {4}networks:.*$/gm) || []);
  assert.deepEqual(uses, ['    networks: [agent]'], 'no other service joins a network by name');
});
