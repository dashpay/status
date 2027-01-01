import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');

test('the metadata guard names the bridge that only the agent is on', () => {
  const compose = read('./compose.yml');
  const bridge = compose.match(/com\.docker\.network\.bridge\.name: (\S+)/)?.[1];
  assert.ok(bridge && bridge.length <= 15, 'an interface name has at most 15 characters');
  assert.equal(read('./metadata-guard.sh').match(/^bridge=(\S+)/m)?.[1], bridge);
  const agent = compose.slice(compose.indexOf('\n  agent:\n'), compose.indexOf('\nnetworks:\n'));
  assert.match(agent, /\n {4}networks: \[agent\]\n/);
  for (const f of readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('compose.yml')))
    assert.doesNotMatch(read(`./${f}`), /network_mode|^\s*(privileged|pid):/m, `${f}: the guard does not hold a container on the host's network`);
  const uses = readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('compose.yml'))
    .flatMap(f => read(`./${f}`).match(/^ {4}networks:.*$/gm) || []);
  assert.deepEqual(uses, ['    networks: [agent]'], 'no other service joins a network by name');
});

test('a rollout sets the guard by the network the running agent is on', () => {
  const deploy = read('./deploy.sh');
  const guard = deploy.slice(deploy.indexOf('\nguard() {\n'), deploy.indexOf('\n}\n', deploy.indexOf('\nguard() {\n')) + 3);
  const roll = deploy.slice(deploy.indexOf('\nroll() {\n'), deploy.indexOf('\n}\n', deploy.indexOf('\nroll() {\n')) + 3);
  const run = ({ networks = '', agent = 'abc', unit = true, up = 0, guardExit = 0 }) => {
    const tmp = mkdtempSync(join(tmpdir(), 'guard-'));
    try {
      writeFileSync(join(tmp, 'metadata-guard.sh'), `echo "$1" > ${tmp}/set\nexit ${guardExit}\n`);
      if (unit) writeFileSync(join(tmp, 'unit'), '');
      // As deploy.sh calls it: under set -e, as a condition.
      const code = execFileSync('sh', ['-c', `set -eu
tmp=${tmp} project=dash-status-v2 only= guard_failed= web_services=web guard_unit=${tmp}/unit
docker() { case "$1" in ps) echo "${agent}" ;; inspect) echo "${networks} " ;; esac; }
compose() { return ${up}; }
${guard}${roll}
if roll; then echo 0$guard_failed; else echo 1$guard_failed; fi`], { encoding: 'utf8' }).trim();
      return [code, existsSync(join(tmp, 'set')) ? readFileSync(join(tmp, 'set'), 'utf8').trim() : null];
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  };
  assert.deepEqual(run({ networks: 'dash-status-v2_agent' }), ['0', 'on']);
  assert.deepEqual(run({ networks: 'dash-status-v2_default' }), ['0', 'off'], 'an agent from before the bridge keeps its access');
  assert.deepEqual(run({ networks: 'dash-status-v2_agent', guardExit: 4 }), ['0on', 'on'], 'a rule that could not be set is remembered');
  assert.match(deploy, /if \[ -n "\$guard_failed" \]; then[\s\S]{0,250}exit 3/);
  assert.deepEqual(run({ agent: '' }), ['0', null], 'no agent, the rule stays as it is');
  assert.deepEqual(run({ networks: 'dash-status-v2_default', up: 1 }), ['1', 'off'], 'a failed rollout stays failed');
  assert.deepEqual(run({ networks: 'dash-status-v2_agent', unit: false }), ['0', null], 'not installed, not touched');
});
