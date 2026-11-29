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
const panelSsh = require('../src/lib/lxcSsh');
const agentSsh = require('../node-agent/lib/lxcSsh');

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

// The SSH repair script must be identical in both engines. It used to rely on
// systemctl and a sed edit of sshd_config, which left the terminal at
// "sshd not reachable" whenever the template had no running systemd.
const sshInput = { sshPort: 25505, password: "pa'ss", username: 'john', agentScript: 'echo agent' };
const panelScript = panelSsh.buildLxcSshBootstrap(Object.assign({ managedBy: 'Venlix panel' }, sshInput));
const agentScript = agentSsh.buildLxcSshBootstrap(Object.assign({ managedBy: 'Venlix node agent' }, sshInput));
assert.strictEqual(withoutHeader(panelScript), withoutHeader(agentScript),
  'panel and node agent must run the same LXC SSH repair');
for (const needed of [
  'Port 25505',
  'PermitRootLogin yes',
  'PasswordAuthentication yes',
  'mkdir -p /etc/ssh /run/sshd /var/log /etc/ssh/ssh_config.d /etc/ssh/sshd_config.d',
  "sed -i '/client\\.conf/d'",
  '[ -L "$_f" ] && [ ! -e "$_f" ]',
  'ssh-keygen -A',
  'PidFile /run/vpanel-sshd.pid',
  '"$SSHD" -t -f /etc/ssh/sshd_vpanel_config',
  '"$SSHD" -f /etc/ssh/sshd_vpanel_config -E /var/log/vpanel-sshd.log',
  'echo "[vpanel-ssh] sshd ready on 25505"',
]) {
  assert(panelScript.includes(needed), 'SSH repair script is missing: ' + needed);
}
assert(!panelScript.includes('systemctl enable'), 'SSH repair must not depend on systemd inside LXC');
assert(panelScript.includes("'root:pa'\\''ss'"), 'passwords with quotes must be shell-quoted');
assert(panelScript.includes("'john:pa'\\''ss'"), 'user passwords with quotes must be shell-quoted');

// Both engines must pass -P so lxc-info / lxc-attach see the same container.
for (const rel of ['../src/services/lxcService.js', '../node-agent/lib/lxc.js']) {
  const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
  assert(src.includes("['-P', lxcPath(vm), '-f', cfgPath, ...startArgs]"),
    rel + ' must start with both -P and -f');
  assert(!src.includes("['-f', cfgPath, '-n', name, '-d'"),
    rel + ' must not start without -P (runtime state would land in /var/lib/lxc)');
  assert(src.includes('startErrorDetail(logFile, r)'),
    rel + ' must report the final LXC error lines');
  assert(src.includes('const sshReady = await ensureSshReady(vm, 30000)'),
    rel + ' must configure sshd before declaring start successful');
  assert(!src.includes('await waitForPort(vm.ssh_port, 15000)'),
    rel + ' must not wait for sshd before bootstrapping it');
  assert(src.includes("sock.once('close', retry)"),
    rel + ' waitForPort must settle on socket close as well as error');
  assert(src.includes('ssh-bootstrap.log'), rel + ' must expose SSH repair output in boot logs');

  // Stop/restart used to trust lxc-stop's exit code and the DB, so a container
  // that ignored SIGTERM was reported as stopped while still RUNNING.
  assert(/async function stop(?:Vm)?\(vm, force = false\)/.test(src),
    rel + ' stop must be async so it can verify the real container state');
  assert(src.includes('if (!isRunning(vm)) return { ok: true, already: true }'),
    rel + ' stop must short-circuit only when lxc-info says STOPPED');
  assert(src.includes('if (r.status === 0 && !isRunning(vm)) return { ok: true }'),
    rel + ' must verify state even when lxc-stop exits zero');
  assert(src.includes('result = await tryStop(vm, cfgPath, true)'),
    rel + ' stop must escalate to a forced stop');
  assert(src.includes('ok: false,\n    error: result.error'),
    rel + ' stop must fail loudly if the container is still RUNNING');
}

// Opening a terminal must repair an already-running container, not just wait.
const appSrc = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
assert(appSrc.includes('await lxcService.ensureSshReady(vm, 30000)'),
  'console:join must repair local LXC sshd before dialling');
assert(appSrc.includes('nodeRegistry.repairSshOnNode(node, vm)'),
  'console:join must repair remote LXC sshd through the node agent');
const agentSrc = fs.readFileSync(path.join(__dirname, '../node-agent/agent.js'), 'utf8');
assert(agentSrc.includes("sub === '/ssh/repair'"), 'node agent must expose SSH repair');
const seedSrc = fs.readFileSync(path.join(__dirname, '../src/services/vmService.js'), 'utf8');
assert(seedSrc.includes("packages.unshift('openssh-server')"),
  'KVM cloud-init must guarantee openssh-server');

// "Can't load config file ... client.conf: No such file or directory" comes from
// an Include line / dangling symlink left by some cloud images. Clean it in the
// guest during cloud-init, not just in the panel-side ssh client.
for (const rel of ['../src/services/vmService.js', '../node-agent/lib/qemu.js']) {
  const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
  assert(src.includes("sed -i '/client\\.conf/d'"),
    rel + ' cloud-init must drop dangling client.conf Include lines');
  assert(src.includes('[ -L "$f" ] && [ ! -e "$f" ]'),
    rel + ' cloud-init must remove dangling client.conf symlinks');
}
assert(agentSrc.includes('const result = await eng.stopVm(vm, force)'),
  'node agent stop endpoint must await the verified LXC stop');
assert(seedSrc.includes('const r = await lxcService.stop(vm, force)'),
  'panel stop must await the verified LXC stop');
assert(seedSrc.includes("'[lxc] stop vm ' + vm.id + ' failed: ' + r.error"),
  'panel must report a failed LXC stop instead of marking the DB stopped');
assert(seedSrc.includes('r = await lxcService.restart(vm)'),
  'panel restart must honour the LXC restart result');
assert(seedSrc.includes('sshd did not become reachable/i.test(String((e && e.message) || e))'),
  'panel restart must tolerate an up container whose sshd is still repairing');
for (const rel of ['../src/routes/webAdmin.js', '../src/routes/webUser.js', '../src/routes/api.js']) {
  const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
  assert(src.includes('r.ok === false') && src.includes('res.status(500)'),
    rel + ' must show the real stop/restart error to the user');
}

// A stale/recycled pidfile made Start report "already running", Stop SIGKILL an
// innocent process, and the terminal dial a dead port. Identify QEMU by cmdline
// and disk path, and verify the daemon AND its ports are really gone.
assert(seedSrc.includes('function isQemuPid(pid)'), 'panel must verify a pidfile points at QEMU');
assert(seedSrc.includes('if (pid > 0 && isQemuPid(pid)) return pid;'),
  'panel must never trust an unverified pidfile');
assert(seedSrc.includes('function pidFromProc(vm)'), 'panel must find QEMU by disk path when the pidfile is stale');
assert(seedSrc.includes('const survivor = pidFromProc(vm);'),
  'panel stop must kill a re-forked/stale-pidfile QEMU');
assert(seedSrc.includes("error: 'QEMU is still RUNNING after stop"),
  'panel stop must fail instead of marking the DB stopped while QEMU lives');
assert(seedSrc.includes('const stopped = await stop(vm, { user });'),
  'panel restart must check stop before starting a second QEMU');
const qemuSrc = fs.readFileSync(path.join(__dirname, '../node-agent/lib/qemu.js'), 'utf8');
assert(qemuSrc.includes('const stopped = stopVm(vm);') && qemuSrc.includes('stopped.ok === false'),
  'node agent restart must check stop before starting a second QEMU');

// Boot-log Clear must not leave the SSH repair transcript behind.
const bootLogSrc = fs.readFileSync(path.join(__dirname, '../src/services/bootLogService.js'), 'utf8');
assert(bootLogSrc.includes("['lxc-start.log', 'console.log', 'ssh-bootstrap.log', 'boot.log', 'qemu.log']"),
  'clearing LXC boot logs must also clear ssh-bootstrap.log');

// Shared sshx terminals call the OpenSSH client directly. Ignore the host's
// ssh_config so a dangling client.conf Include cannot print into the terminal.
const sshxSrc = fs.readFileSync(path.join(__dirname, '../src/services/sshxService.js'), 'utf8');
assert(sshxSrc.includes("'-F', '/dev/null'"), 'sshx terminals must ignore host ssh_config');

// Remote Start/Restart/SSH-repair do real work on the node (apt, image fetch,
// forced stop). The old 60s proxy timeout cut them off mid-work.
const nodeRegSrc = fs.readFileSync(path.join(__dirname, '../src/services/nodeRegistry.js'), 'utf8');
assert(nodeRegSrc.includes('/start`, timeout: 300000'), 'remote start must allow slow image/SSH bootstrap');
assert(nodeRegSrc.includes('/restart`, timeout: 300000'), 'remote restart must allow slow image/SSH bootstrap');
assert(nodeRegSrc.includes('/ssh/repair`, body: \'{}\', timeout: 400000'),
  'remote SSH repair must not be cut off while apt is still running');

console.log('LXC/KVM config, SSH, power-control and terminal regression tests passed.');
