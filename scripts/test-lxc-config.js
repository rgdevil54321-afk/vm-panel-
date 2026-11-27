'use strict';
// Regression test for the LXC start failure.
//
// The container config used to contain `lxc.hook.autodev = 1`. That key is a
// PATH TO A HOOK SCRIPT, not the boolean (which is `lxc.autodev`), so lxc-start
// tried to execute a program named "1" and every container failed to boot with
// "Failed to run autodev hooks". This test guards the generated config and the
// start invocation in both engines (panel + node agent).

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const panel = require('../src/lib/lxcConfig');
const agent = require('../node-agent/lib/lxcConfig');

const base = {
  name: 'vp-42-test',
  rootfsPath: '/var/lib/vps/42/rootfs',
  memory: '16384',
  cpus: '4',
  hostMemMb: 256000,
};

function render(mod, overrides = {}, managedBy) {
  return mod.buildLxcConfig(Object.assign({}, base, overrides, managedBy ? { managedBy } : {}));
}

function withoutHeader(text) {
  return text.split('\n').slice(1).join('\n');
}

const cases = [
  {},
  { memory: '512', cpus: '1', hostMemMb: 0 },
  { memory: 'not-a-number', cpus: 'not-a-number', hostMemMb: 0 },
  { memory: '100000', cpus: '8', hostMemMb: 100000 },
];

for (const overrides of cases) {
  const a = render(panel, overrides);
  const b = render(agent, overrides, 'Venlix node agent');
  assert.strictEqual(withoutHeader(a), withoutHeader(b),
    'panel and node agent must generate identical LXC config for ' + JSON.stringify(overrides));

  assert(!a.includes('lxc.hook.autodev'),
    'lxc.hook.autodev is a script path, not a boolean: ' + a);
  assert(a.includes('lxc.autodev = 1'), 'autodev must populate /dev');
  assert(a.includes('lxc.pty.max = 1024'), 'sshd needs a devpts instance');
  assert(!a.includes('lxc.pty.max = 0'), 'pty.max=0 breaks SSH logins');
  assert(a.includes('bind,create=file,optional'), 'missing /dev/net/tun must not abort start');
  assert(a.includes('lxc.mount.auto = proc:mixed sys:mixed cgroup:mixed'),
    'minimal templates need /proc and /sys');
  assert(a.includes('lxc.cap.drop = sys_module mac_admin mac_override sys_time'),
    'rented containers must not keep every host capability');
  assert.strictEqual((a.match(/lxc\.apparmor\.profile/g) || []).length, 1,
    'duplicate apparmor profile lines are confusing and version-sensitive');
}

const cfg = render(panel);
assert(cfg.includes('lxc.cgroup2.memory.high = 16384M'));
assert(cfg.includes('lxc.cgroup2.memory.max = 24576M'));
assert(cfg.includes('lxc.cgroup2.cpu.max = 400000 100000'));
assert(render(panel, { memory: '100000', hostMemMb: 100000 }).includes('lxc.cgroup2.memory.max = 100000M'),
  'memory.max must never exceed the host RAM');

// Both engines must pass -P so lxc-info / lxc-attach see the same container.
for (const rel of ['../src/services/lxcService.js', '../node-agent/lib/lxc.js']) {
  const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
  assert(src.includes("['-P', lxcPath(vm), '-f', cfgPath, ...startArgs]"),
    rel + ' must start with both -P and -f');
  assert(!src.includes("['-f', cfgPath, '-n', name, '-d'"),
    rel + ' must not start without -P (runtime state would land in /var/lib/lxc)');
  assert(src.includes('startErrorDetail(logFile, r)'),
    rel + ' must report the final LXC error lines');
}

console.log('LXC config regression tests passed.');
