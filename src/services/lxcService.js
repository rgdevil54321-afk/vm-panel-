'use strict';
// ============================================================================
// LXC container engine (panel-side, primary node).
//
// A system container is not a virtual machine: it shares the host kernel, so
//   * memory is a cgroup *limit* rather than a hard reservation, which is why
//     containers can be handed much larger RAM figures than a KVM guest can,
//   * there is no qemu process, no qcow2 disk, no cloud-init, no serial console.
//
// What replaces each QEMU concept:
//   qcow2 disk      -> a directory of unpacked distro rootfs (rootfs/)
//   qemu.pid        -> the lxc-* CLI reports state; we keep our own pid marker
//   boot.log/serial -> captured via `lxc-start -l ... -o ...` + journalctl
//   hostfwd ports   -> host networking, so sshd runs on its own port inside the
//                      container and the panel dials 127.0.0.1:<ssh_port>
//   cloud-init seed -> post-start bootstrap (password, sshd, vpanel-agent)
//
// Everything here shells out to the lxc CLI (lxc-create / lxc-start / ...) which
// is what ships with lxc / lxd-hosted classic lxc on Debian and Ubuntu.
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { buildLxcSshBootstrap } = require('../lib/lxcSsh');

function hostLoadInfo() {
  try {
    const load = os.loadavg && os.loadavg()[0];
    const cores = os.cpus ? os.cpus().length : 1;
    if (typeof load === 'number' && cores > 0) {
      return { load, cores, ratio: load / cores };
    }
  } catch (_) {}
  return { load: 0, cores: 1, ratio: 0 };
}

function assertHostNotOverloaded(action = 'start') {
  const info = hostLoadInfo();
  if (info.ratio >= 0.98) {
    throw new Error(`Host is overloaded (load ${info.load.toFixed(2)} / ${info.cores} cores). Free up CPU/RAM before trying to ${action} an LXC VPS.`);
  }
}
const config = require('../lib/config');
const { settings } = require('../lib/db');
const logger = require('../lib/logger');
const { buildLxcConfig } = require('../lib/lxcConfig');

const VM_DIR = config.vmDir;
// Templates are downloaded once and reused for every container of that distro.
const TEMPLATE_CACHE = path.join(VM_DIR, '.lxc-templates');
const TEMPLATE_SERVER = process.env.LXC_TEMPLATE_SERVER || 'https://images.linuxcontainers.org';

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
function run(bin, args, { timeout = 120000, input = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message });
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { try { child.kill('SIGKILL'); } catch (_) {} }
    }, timeout);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { done = true; clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + e.message }); });
    child.on('close', (code) => { done = true; clearTimeout(timer); resolve({ code, stdout, stderr }); });
    if (input != null) { try { child.stdin.end(input); } catch (_) {} }
    else { try { child.stdin.end(); } catch (_) {} }
  });
}

function hasBin(bin) {
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
}

function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// Total physical RAM in MB, used only to clamp a container's hard memory cap so
// it can never exceed what the node can actually back. Returns 0 when unknown.
function hostMemMb() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = txt.match(/^MemTotal:\s+(\d+)\s+kB/m);
    if (m) return Math.floor(parseInt(m[1], 10) / 1024);
  } catch (_) {}
  return 0;
}

// lxc-* can be missing on a host that was set up for VMs only. Every caller that
// needs it checks this first so the user gets an actionable message instead of
// an ENOENT.
function lxcAvailable() {
  return hasBin('lxc-create') && hasBin('lxc-start');
}

function containerDir(vm) {
  return path.join(VM_DIR, String(vm.id));
}

function now() {
  return new Date().toISOString();
}

function genAgentToken() {
  return crypto.randomBytes(24).toString('hex');
}

function genPassword() {
  return crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
}

// Name registered with the host's lxc. Prefixed so containers created by the
// panel never collide with unrelated ones on the same host, and derived from the
// row id so it is stable across restarts.
function containerName(vm) {
  return 'vp-' + vm.id + '-' + String(vm.name || 'ct').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}

// The lxc CLI resolves `-n <name>` as `<lxcpath>/<name>/config`, defaulting to
// /var/lib/lxc. The panel keeps each container inside its VM directory instead,
// so EVERY lxc command must be told where to look with `-P <lxcpath>`.
// Omitting it is not a cosmetic problem: `lxc-start -n vp-1-test` with no -P
// looks in /var/lib/lxc/vp-1-test/config, finds nothing, and dies with
// "No container config specified" - exactly the failure this helper prevents.
function lxcPath(vm) {
  const dir = path.join(containerDir(vm), 'lxc');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Build the argv prefix every lxc CLI call needs so it sees the right path.
function lxcArgs(vm, args) {
  return ['-P', lxcPath(vm), ...args];
}

// ---------------------------------------------------------------------------
// OS / template catalog
// ---------------------------------------------------------------------------
// Tuple: [label, distro, release, arch]. Built from settings so admins only ever
// edit friendly names in Admin -> Settings.
function getLxcOsList() {
  let raw = settings.get('vm.os_list_lxc');
  try { if (typeof raw === 'string') raw = JSON.parse(raw); } catch (_) { raw = []; }
  return Array.isArray(raw) ? raw : [];
}

function findTemplateEntry(list, id) {
  return list.find((o) => o[0] === id || (o[1] + '/' + o[2]) === id) || null;
}

// images.linuxcontainers.org does NOT expose .../default/rootfs.tar.xz directly.
// Each release/arch publishes one directory per daily build, e.g.
//   /images/ubuntu/noble/amd64/default/20261018_07:42/rootfs.tar.xz
// and the newest build is simply the highest date-named subdirectory (there is
// no LATEST symlink on this mirror). Return the directory listing URL, then
// resolve the newest build inside it.
function baseDirUrl(entry) {
  const [, distro, release, arch] = entry;
  return `${TEMPLATE_SERVER}/images/${distro}/${release}/${arch || 'amd64'}/default/`;
}

// Pick the newest YYYYMMDD_HH:MM build directory out of an Apache listing.
function newestBuild(html) {
  const names = (html || '').match(/\d{8}_\d{2}:\d{2}/g) || [];
  if (!names.length) return null;
  // Lexicographic order works because the format is fixed-width.
  return names.sort()[names.length - 1];
}

// Resolve the concrete rootfs.tar.xz URL for a template, following the
// per-build directory layout above. Returns null if the listing has no builds.
async function templateUrl(entry) {
  const listing = await run('sh', ['-c',
    `curl -fsSL ${shq(baseDirUrl(entry))} 2>/dev/null || wget -qO- ${shq(baseDirUrl(entry))} 2>/dev/null`
  ], { timeout: 30000 });
  const build = newestBuild(listing.stdout);
  if (!build) return null;
  return baseDirUrl(entry) + build.replace(':', '%3A') + '/rootfs.tar.xz';
}

function cachedTemplatePath(entry) {
  const [, distro, release, arch] = entry;
  return path.join(TEMPLATE_CACHE, `${distro}-${release}-${arch || 'amd64'}.tar.xz`);
}

// Download the rootfs tarball once, reuse it for every container of that distro.
async function ensureTemplate(entry, onProgress) {
  fs.mkdirSync(TEMPLATE_CACHE, { recursive: true });
  const dest = cachedTemplatePath(entry);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 * 1024) return dest;
  const tmp = dest + '.part';
  const url = await templateUrl(entry);
  if (!url) {
    throw new Error('Could not find any published build for ' + entry[0] + ' at ' + baseDirUrl(entry) + ' — check the template entry (distro/release) in Admin → Settings.');
  }
  if (onProgress) onProgress('Downloading ' + entry[0] + ' rootfs...');
  // wget/curl both land here; wget is already a panel dependency for images.
  const bin = hasBin('wget') ? 'wget' : (hasBin('curl') ? 'curl' : null);
  if (!bin) throw new Error('Neither wget nor curl is installed - cannot download the container rootfs');
  const args = bin === 'wget'
    ? ['-q', '-O', tmp, url]
    : ['-sSL', '-o', tmp, url];
  const r = await run(bin, args, { timeout: 30 * 60 * 1000 });
  if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1024 * 1024) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('Template download failed for ' + entry[0] + ': ' + (r.stderr || 'empty download').slice(0, 300));
  }
  fs.renameSync(tmp, dest);
  return dest;
}

// ---------------------------------------------------------------------------
// config generation
// ---------------------------------------------------------------------------
// Host networking: the container shares the host netns, so sshd inside it binds
// the host port directly. That is what keeps the console, the file manager and
// the guest agent working with exactly the same 127.0.0.1:<port> dial the QEMU
// path already uses - no bridge, no NAT, no hostfwd.
function writeConfig(vm) {
  const dir = containerDir(vm);
  // lxc CLI layout: <lxcpath>/<name>/config. lxcPath() creates the parent.
  const cfgDir = path.join(lxcPath(vm), containerName(vm));
  fs.mkdirSync(cfgDir, { recursive: true });
  // The config is regenerated below on every call, so an older install that put
  // it at the previous (non-CLI) location just leaves a stale file behind. Sweep
  // it so nothing downstream can read the wrong one.
  try {
    const stale = path.join(dir, 'lxc', 'config');
    if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
  } catch (_) {}
  const text = buildLxcConfig({
    name: containerName(vm),
    rootfsPath: path.join(dir, 'rootfs'),
    memory: vm.memory,
    cpus: vm.cpus,
    hostMemMb: hostMemMb(),
  });

  fs.writeFileSync(path.join(cfgDir, 'config'), text, 'utf8');
  return path.join(cfgDir, 'config');
}

// Look at /etc/subuid and /etc/subgid for a range we can map into. Returns null
// when the host is not set up for unprivileged containers.
function canUseUnprivileged() {
  try {
    const readRange = (file) => {
      const txt = fs.readFileSync(file, 'utf8');
      for (const line of txt.split('\n')) {
        const m = line.match(/^root:(\d+):(\d+)\s*$/);
        if (m) return parseInt(m[1], 10);
      }
      return null;
    };
    const uidBase = readRange('/etc/subuid');
    const gidBase = readRange('/etc/subgid');
    if (uidBase == null || gidBase == null) return null;
    return { uidBase, gidBase };
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------
// lxc-info is the authoritative source: the container may have been started or
// stopped outside the panel, so never trust the DB column for a local container.
function isRunning(vm) {
  if (!hasBin('lxc-info')) return false;
  const name = containerName(vm);
  // The panel's lxcpath is authoritative, but an older build started containers
  // with -f and no -P, which registers them in /var/lib/lxc. Check both so
  // those containers are still seen (and can be stopped) after an upgrade.
  for (const args of [['-P', lxcPath(vm), '-n', name, '-s'], ['-n', name, '-s']]) {
    const r = spawnSync('lxc-info', args, { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0 && r.stdout && /RUNNING/i.test(r.stdout)) return true;
  }
  return false;
}

function statusOf(vm) {
  return isRunning(vm) ? 'running' : 'stopped';
}

function rootfsReady(vm) {
  const root = path.join(containerDir(vm), 'rootfs');
  try {
    return fs.existsSync(path.join(root, 'etc')) || fs.existsSync(path.join(root, 'bin'));
  } catch (_) {
    return false;
  }
}

// Unpack the cached template into the container's rootfs directory. Runs once,
// at creation time, so the first `start` is instant.
async function unpackRootfs(vm, entry, onProgress) {
  const dir = containerDir(vm);
  const root = path.join(dir, 'rootfs');
  if (rootfsReady(vm)) return;
  const tarball = await ensureTemplate(entry, onProgress);
  fs.mkdirSync(root, { recursive: true });
  if (onProgress) onProgress('Unpacking rootfs...');
  // xz is not guaranteed; busybox tar handles .tar.xz on every modern distro.
  const r = await run('tar', ['-xpf', tarball, '-C', root], { timeout: 30 * 60 * 1000 });
  if (r.code !== 0) {
    throw new Error('Failed to unpack the rootfs: ' + (r.stderr || 'tar exited ' + r.code).slice(0, 300));
  }
  // Tiny template fixups: container templates assume the lxc tooling is present.
  writeContainerIdentity(vm, root);
}

// Write the hostname and a root password hash straight into the rootfs, so the
// container is reachable over SSH without cloud-init (which LXC has none of).
function writeContainerIdentity(vm, root) {
  const hostname = String(vm.hostname || vm.name || 'venlix').replace(/[^a-zA-Z0-9.-]/g, '').slice(0, 63) || 'venlix';
  try { fs.writeFileSync(path.join(root, 'etc/hostname'), hostname + '\n', 'utf8'); } catch (_) {}
  try {
    const hosts = path.join(root, 'etc/hosts');
    let txt = '';
    try { txt = fs.readFileSync(hosts, 'utf8'); } catch (_) {}
    if (!txt.includes(hostname)) {
      txt = txt.replace(/127\.0\.1\.1.*\n/, '') + `\n127.0.1.1\t${hostname}\n`;
      fs.writeFileSync(hosts, txt.replace(/^\n+/, ''), 'utf8');
    }
  } catch (_) {}
  // The container shares the host network namespace, but DNS is per mount
  // namespace. Tarball templates often point /etc/resolv.conf at a systemd path
  // that does not exist inside the rootfs, which makes the sshd install step
  // fail with "Could not resolve archive.ubuntu.com". Seed the host resolvers.
  try {
    const resolv = fs.readFileSync('/etc/resolv.conf', 'utf8').trim();
    if (resolv) fs.writeFileSync(path.join(root, 'etc/resolv.conf'), resolv + '\n', 'utf8');
  } catch (_) {}
  // Root password hash: openssl is a hard dependency of the panel already, and
  // falling back to chpasswd happens in the bootstrap script.
  if (vm.password) {
    try {
      const r = spawnSync('openssl', ['passwd', '-6', String(vm.password)], { encoding: 'utf8', timeout: 15000 });
      if (r.status === 0 && r.stdout && r.stdout.trim()) {
        const shadow = path.join(root, 'etc/shadow');
        let txt = fs.readFileSync(shadow, 'utf8');
        txt = txt.replace(/^root:[^:]*:/m, 'root:' + r.stdout.trim() + ':');
        fs.writeFileSync(shadow, txt, 'utf8');
      }
    } catch (e) {
      logger.warn('[lxc] could not pre-set the root password for vm ' + vm.id + ': ' + e.message);
    }
  }
}

// Everything that has to happen once the container is up: sshd listening on the
// panel's port, the guest agent installed so the file manager works, the
// customer's chosen username created. The old version sed-edited sshd_config,
// then called systemctl and returned immediately; on templates with no
// openssh-server or no running systemd that left the terminal permanently at
// "sshd not reachable". The generated script now installs, configures AND
// starts sshd itself, and verifies it before returning.
async function bootstrap(vm) {
  const name = containerName(vm);
  const script = buildLxcSshBootstrap({
    sshPort: vm.ssh_port,
    password: vm.password,
    username: vm.username,
    agentScript: agentInstallScript(vm),
    managedBy: 'Venlix panel',
  });
  const r = await run('lxc-attach', lxcArgs(vm, ['-n', name, '--', '/bin/sh', '-c', script]), { timeout: 180000 });

  // Keep the repair output next to lxc-start.log so Boot Logs shows *why* sshd
  // failed instead of a bare connection-refused. Never write the script itself:
  // it contains the account password.
  const logFile = path.join(containerDir(vm), 'ssh-bootstrap.log');
  const entry = `\n=== SSH bootstrap ${now()} (exit ${r.code}) ===\n${r.stdout || ''}\n${r.stderr || ''}\n`;
  try { fs.appendFileSync(logFile, entry, 'utf8'); } catch (_) {}

  if (r.code !== 0) {
    logger.warn('[lxc] bootstrap for vm ' + vm.id + ' reported: ' + (r.stderr || r.stdout || 'exit ' + r.code).slice(0, 400));
  }
  return r;
}

// The same agent the QEMU guests run, fetched from the panel tree. Kept as a
// shell pipeline so the container needs nothing but curl/wget and python3.
function agentInstallScript(vm) {
  const token = vm.agent_token || '';
  const port = vm.agent_port || 9090;
  if (!token) return '';
  return [
    `mkdir -p /opt/vpanel`,
    `printf '%s' '${token}' > /etc/vpanel-agent.token`,
    `chmod 600 /etc/vpanel-agent.token`,
    // Prefer a copy already staged in the VM dir (panel ships it), fall back to
    // fetching from the repo so a fresh node works with no extra setup.
    `(cp /opt/vpanel/agent.py /opt/vpanel/vpanel-agent.py 2>/dev/null) || (command -v curl >/dev/null && curl -sSfL ${agentSourceUrl()} -o /opt/vpanel/vpanel-agent.py) || true`,
    `if [ -f /opt/vpanel/vpanel-agent.py ]; then VPANEL_AGENT_PORT=${port} nohup python3 /opt/vpanel/vpanel-agent.py >/var/log/vpanel-agent.log 2>&1 & fi`,
    `true`
  ].join('\n');
}

function agentSourceUrl() {
  const repo = process.env.VENLIX_REPO || 'https://raw.githubusercontent.com/rgdevil54321-afk/vm-panel-/main';
  return repo.replace(/\.git$/, '').replace(/\/$/, '') + '/scripts/vpanel-agent.py';
}

// Start a container. Mirrors vmService.start's contract: resolve to a small
// result object rather than throwing, so the route layer can report a reason.
async function start(vm) {
  try { assertHostNotOverloaded('start'); } catch (e) { throw e; }
  if (!lxcAvailable()) {
    throw new Error('LXC is not installed on this node. Run: apt-get install -y lxc lxc-templates (or use a QEMU machine).');
  }
  if (!rootfsReady(vm)) {
    throw new Error('Container rootfs is missing. Reinstall this machine to recreate it.');
  }
  if (isRunning(vm)) return { ok: true, already: true };

  const dir = containerDir(vm);
  const cfgPath = writeConfig(vm);
  const logFile = path.join(dir, 'lxc-start.log');
  const name = containerName(vm);

  // Guard against a stale registration left by an unclean shutdown. Try the
  // panel's own lxcpath first, then the default one for containers started by
  // an older build (which used -f without -P).
  try { spawnSync('lxc-stop', lxcArgs(vm, ['-n', name, '-k']), { stdio: 'ignore', timeout: 20000 }); } catch (_) {}
  try { spawnSync('lxc-stop', ['-n', name, '-k'], { stdio: 'ignore', timeout: 20000 }); } catch (_) {}
  try { spawnSync('lxc-stop', ['-f', cfgPath, '-n', name, '-k'], { stdio: 'ignore', timeout: 20000 }); } catch (_) {}

  // Start a fresh log so a previous failure cannot be reported instead of this
  // attempt's real error.
  try { fs.writeFileSync(logFile, ''); } catch (_) {}

  // Always pass BOTH -P and -f: -P puts the runtime state (what lxc-info and
  // lxc-attach later read) in the panel's lxcpath, while -f makes the config
  // path explicit. The old first attempt omitted -P, so a successful start was
  // registered in /var/lib/lxc and then reported as "did not reach RUNNING".
  const startArgs = ['-n', name, '-d', '-l', 'DEBUG', '-o', logFile];
  let r = await run('lxc-start', ['-P', lxcPath(vm), '-f', cfgPath, ...startArgs], { timeout: 120000 });
  if (r.code !== 0) {
    // Second attempt: let the CLI find <lxcpath>/<name>/config itself. Some
    // LXC builds are picky about combining -f with -P; the config is already
    // written to the path the CLI expects.
    r = await run('lxc-start', ['-P', lxcPath(vm), ...startArgs], { timeout: 120000 });
  }
  if (r.code !== 0) {
    throw new Error('Container failed to start:\n' + startErrorDetail(logFile, r));
  }

  // Wait for the registered state, not just the process exit.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (isRunning(vm)) break;
    await sleep(400);
  }
  if (!isRunning(vm)) {
    throw new Error('Container did not reach RUNNING in time. Last log:\n' + startErrorDetail(logFile, null));
  }

  // The container being RUNNING says nothing about sshd. Install/configure/
  // start it FIRST, then wait for the port. The old order waited 15s on a port
  // nothing was listening on and fired bootstrap in the background, so every
  // fresh template reported "sshd not reachable" in the terminal.
  const sshReady = await ensureSshReady(vm, 30000);
  if (!sshReady) {
    throw new Error(
      `Container started but sshd did not become reachable on 127.0.0.1:${vm.ssh_port}. ` +
      `Open the Boot Logs tab for the ssh-bootstrap.log output. If openssh-server could not be installed, reinstall this container with an OS image that includes it.`
    );
  }
  return { ok: true };
}

// Every lxc-stop invocation must agree on where the container lives. Try the
// panel's -P path first, then the legacy default lxcpath (containers started by
// an older build), then the explicit -f config form. lxc-stop exiting nonzero
// is not enough: only lxc-info saying "STOPPED" is a real success.
function stopAttempts(vm, cfgPath, kill) {
  const name = containerName(vm);
  const flags = kill ? ['-k'] : [];
  const attempts = [
    ['-P', lxcPath(vm), '-n', name, ...flags],
    ['-n', name, ...flags],
  ];
  if (cfgPath) attempts.push(['-f', cfgPath, '-n', name, ...flags]);
  return attempts;
}

async function tryStop(vm, cfgPath, kill) {
  let lastError = '';
  for (const args of stopAttempts(vm, cfgPath, kill)) {
    let r;
    try {
      r = spawnSync('lxc-stop', args, { encoding: 'utf8', timeout: kill ? 20000 : 60000 });
    } catch (e) {
      lastError = String((e && e.message) || e);
      continue;
    }
    // Even a zero exit is only a success when lxc-info confirms the state.
    if (r.status === 0 && !isRunning(vm)) return { ok: true };
    lastError = String(r.stderr || (r.error && r.error.message) || ('lxc-stop exited ' + r.status));
    // "not running" is a success as far as the panel is concerned.
    if (!isRunning(vm)) return { ok: true };
  }
  return { ok: !isRunning(vm), error: lastError };
}

async function stop(vm, force = false) {
  if (!hasBin('lxc-stop')) return { ok: false, error: 'LXC is not installed on this node' };
  if (!isRunning(vm)) return { ok: true, already: true };

  let cfgPath;
  try { cfgPath = writeConfig(vm); } catch (_) {}

  let result = await tryStop(vm, cfgPath, force);
  if (result.ok) return { ...result, forced: !!force };

  // A graceful stop that leaves the container RUNNING is a failure, not a
  // success. Escalate to SIGKILL so Stop/Force Stop actually work.
  if (!force) {
    result = await tryStop(vm, cfgPath, true);
    if (result.ok) return { ok: true, forced: true };
  }
  return {
    ok: false,
    error: result.error || 'Container is still RUNNING after lxc-stop (including forced stop)',
  };
}

async function restart(vm) {
  const stopped = await stop(vm, false);
  if (!stopped.ok) {
    return { ok: false, error: 'Could not stop container for restart: ' + stopped.error };
  }
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && isRunning(vm)) await sleep(300);
  if (isRunning(vm)) {
    const killed = await stop(vm, true);
    if (!killed.ok) return { ok: false, error: 'Could not stop container for restart: ' + killed.error };
  }
  await sleep(500);
  return start(vm);
}

// Delete a container and its rootfs. `lxc-destroy` handles unregistering; the
// directory itself is removed by the caller along with the VM row.
function remove(vm) {
  const name = containerName(vm);
  if (isRunning(vm)) {
    try { spawnSync('lxc-stop', lxcArgs(vm, ['-n', name, '-k']), { stdio: 'ignore', timeout: 20000 }); } catch (_) {}
    try { spawnSync('lxc-stop', ['-n', name, '-k'], { stdio: 'ignore', timeout: 20000 }); } catch (_) {}
  }
  if (hasBin('lxc-destroy')) {
    let r = spawnSync('lxc-destroy', lxcArgs(vm, ['-n', name]), { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) {
      // Older containers were registered in the default lxcpath.
      r = spawnSync('lxc-destroy', ['-n', name], { encoding: 'utf8', timeout: 30000 });
    }
    if (r.status !== 0 && !/does not exist|no such container/i.test(String(r.stderr || ''))) {
      logger.warn('[lxc] lxc-destroy for ' + name + ': ' + String(r.stderr || '').slice(0, 200));
    }
  }
}

// ---------------------------------------------------------------------------
// stats - read straight from the container's cgroup, which is exact rather than
// the ps-based estimate the QEMU path has to use.
// ---------------------------------------------------------------------------
function cgroupPath(vm) {
  // lxc puts each container under its own cgroup; the exact parent differs
  // between cgroup v1 and v2, so probe both.
  const name = containerName(vm);
  const candidates = [
    `/sys/fs/cgroup/lxc.payload.${name}`,
    `/sys/fs/cgroup/lxc/${name}`,
    `/sys/fs/cgroup/lxc.monitor.${name}`,
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (_) {}
  }
  return null;
}

function readInt(file) {
  try { const n = parseInt(fs.readFileSync(file, 'utf8').trim(), 10); return Number.isFinite(n) ? n : null; } catch (_) { return null; }
}

function liveStats(vm) {
  const out = { running: isRunning(vm), uptimeSeconds: null, memUsage: null, cpuUsage: null, diskActualUsage: null };
  const cg = cgroupPath(vm);
  if (cg) {
    const memCur = readInt(path.join(cg, 'memory.current'));
    if (memCur != null) out.memUsage = memCur;
    out.memoryLimit = readInt(path.join(cg, 'memory.max'));
  }
  // Disk: the rootfs is a real directory, du is the honest number.
  try {
    out.diskActualUsage = dirSize(path.join(containerDir(vm), 'rootfs'));
  } catch (_) {}
  // Uptime from the host's view of the container's init pid.
  const pid = containerInitPid(vm);
  if (pid) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const bootTime = parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
      const startTicks = parseInt(stat.split(') ')[1].split(' ')[19], 10);
      const hz = 100; // USER_HZ is 100 on every supported platform
      out.uptimeSeconds = Math.max(0, Math.round(bootTime - startTicks / hz));
    } catch (_) {}
  }
  return out;
}

function containerInitPid(vm) {
  if (!hasBin('lxc-info')) return null;
  const name = containerName(vm);
  for (const args of [['-P', lxcPath(vm), '-n', name, '-p'], ['-n', name, '-p']]) {
    const r = spawnSync('lxc-info', args, { encoding: 'utf8', timeout: 8000 });
    if (r.status === 0 && r.stdout) {
      const m = String(r.stdout).match(/\d+/);
      if (m) return parseInt(m[0], 10);
    }
  }
  return null;
}

// Recursive size without pulling in a dependency. Only used for the stats tile.
function dirSize(dir, seen = { bytes: 0 }) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return seen.bytes; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) { dirSize(p, seen); }
      else if (e.isFile()) { seen.bytes += fs.statSync(p).size; }
    } catch (_) {}
  }
  return seen.bytes;
}

// Network totals come from the container's own /proc/net/dev via attach, which is
// accurate for host networking regardless of which veth (if any) is involved.
async function netTotals(vm) {
  const name = containerName(vm);
  const tail = ['-n', name, '--', '/bin/sh', '-c', 'cat /proc/net/dev 2>/dev/null'];
  let r = await run('lxc-attach', ['-P', lxcPath(vm), ...tail], { timeout: 15000 });
  if (r.code !== 0) r = await run('lxc-attach', tail, { timeout: 15000 });
  if (r.code !== 0) return { rx: 0, tx: 0 };
  let rx = 0;
  let tx = 0;
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^\s*([^\s:]+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/);
    if (m && m[1] !== 'lo') { rx += parseInt(m[2], 10); tx += parseInt(m[3], 10); }
  }
  return { rx, tx };
}

// Boot output: lxc logs go to lxc-start.log plus the container's console. Stitch
// whatever exists so the boot log pane shows something useful.
function bootLog(vm) {
  const dir = containerDir(vm);
  const parts = [];
  for (const f of ['lxc-start.log', 'console.log', 'ssh-bootstrap.log']) {
    const p = path.join(dir, f);
    try { if (fs.existsSync(p)) parts.push(fs.readFileSync(p, 'utf8')); } catch (_) {}
  }
  return parts.join('\n');
}

function clearBootLog(vm) {
  const dir = containerDir(vm);
  for (const f of ['lxc-start.log', 'console.log', 'ssh-bootstrap.log']) {
    try { fs.truncateSync(path.join(dir, f), 0); } catch (_) {}
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// disk: the container's rootfs is a directory tree, so "disk size" is enforced
// by how much the filesystem allows rather than by a qcow2 allocation.
// ---------------------------------------------------------------------------
function resizeDisk(vm, newSize) {
  // Record the new limit; the rootfs is a directory on the node's filesystem.
  return { ok: true, disk_size: newSize };
}

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------
function readTail(file, bytes = 4000) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - bytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (_) {
    return '';
  }
}

// lxc-start -l DEBUG writes thousands of DEBUG/TRACE lines. The old error path
// took the FIRST 400 characters of the last 4 KB, which is why the panel showed
// namespace-preservation chatter and hid the actual "ERROR: ..." line that
// followed it. Prefer the last real error/warning lines instead.
function startErrorDetail(logFile, result, maxLines = 12) {
  const raw = readTail(logFile, 64 * 1024);
  const lines = raw.split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter(Boolean);
  const errors = lines.filter((line) => /\b(ERROR|WARN|CRIT|ALERT|EMERG)\b/.test(line));
  const nonDebug = lines.filter((line) => !/\b(DEBUG|TRACE)\b/.test(line));
  const picked = (errors.length ? errors : (nonDebug.length ? nonDebug : lines)).slice(-maxLines);
  let detail = picked.join('\n').trim();
  const stderr = String((result && result.stderr) || '').trim();
  if (stderr && !detail.includes(stderr)) detail = detail ? detail + '\n' + stderr : stderr;
  if (!detail) detail = 'lxc-start exited ' + ((result && result.code) != null ? result.code : 'unknown');
  // Keep the final (root-cause) part when the whole thing is still long.
  if (detail.length > 2000) detail = detail.slice(-2000);
  return detail;
}

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

// One repair at a time per container: ten terminal tabs must not run ten
// concurrent apt installs inside the same rootfs.
const SSH_REPAIR = new Map();

// Bring sshd up on a container that is already RUNNING. Used by start() and by
// console:join, so an old container that booted before this fix heals itself
// the first time the customer opens its terminal.
async function ensureSshReady(vm, timeoutMs = 30000) {
  if (!vm || !vm.ssh_port || !isRunning(vm)) return false;
  if (await waitForPort(vm.ssh_port, 1200)) return true;

  const key = String(vm.id);
  if (SSH_REPAIR.has(key)) return SSH_REPAIR.get(key);

  const job = (async () => {
    // Another tab may have fixed it while we waited for the lock.
    if (await waitForPort(vm.ssh_port, 800)) return true;
    logger.info(`[lxc] vm ${vm.id}: sshd not listening on ${vm.ssh_port}; starting SSH repair`);

    let r = await bootstrap(vm);
    if (r.code === 0 && await waitForPort(vm.ssh_port, timeoutMs)) return true;

    // A slow apt mirror or a not-yet-mounted /run can make the first pass fail.
    // Retry once with a fresh script before giving the user an error.
    await sleep(1500);
    r = await bootstrap(vm);
    const ok = r.code === 0 && await waitForPort(vm.ssh_port, timeoutMs);
    if (!ok) {
      logger.warn(`[lxc] vm ${vm.id}: sshd still not reachable on ${vm.ssh_port} after SSH repair`);
    }
    return ok;
  })().finally(() => { SSH_REPAIR.delete(key); });

  SSH_REPAIR.set(key, job);
  return job;
}

function waitForPort(port, timeoutMs) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const net = require('net');
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let retryTimer = null;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      resolve(ok);
    };
    const retry = () => {
      if (settled || retryTimer) return;
      if (Date.now() >= deadline) return finish(false);
      retryTimer = setTimeout(() => { retryTimer = null; attempt(); }, 400);
    };
    const attempt = () => {
      if (settled) return;
      if (Date.now() >= deadline) return finish(false);
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.setTimeout(Math.min(2000, Math.max(250, deadline - Date.now())), () => sock.destroy());
      let banner = '';
      // A completed TCP connect is not proof of sshd: a stale listener or a
      // stray QEMU hostfwd can own this port. OpenSSH sends its version banner
      // immediately, so require it before declaring the container SSH-ready.
      sock.on('data', (chunk) => {
        if (settled) return;
        banner += chunk.toString('utf8', 0, 256);
        if (/(^|\n)SSH-2\.0-/.test(banner)) {
          sock.destroy();
          finish(true);
        }
      });
      sock.once('error', retry);
      // A timed-out connect destroys the socket without emitting 'error'. The
      // old implementation only listened for 'error', so waitForPort could hang
      // forever and the terminal never got past "sshd not yet reachable".
      sock.once('close', retry);
    };
    attempt();
  });
}

// ---------------------------------------------------------------------------
// creation entry point, called by vmService.create
// ---------------------------------------------------------------------------
async function createContainer({ vm, entry, onProgress }) {
  if (!lxcAvailable()) {
    throw new Error('LXC is not installed on this node. Run: apt-get install -y lxc lxc-templates');
  }
  const dir = containerDir(vm);
  fs.mkdirSync(dir, { recursive: true });
  await unpackRootfs(vm, entry, onProgress);
  writeConfig(vm);
  return dir;
}

// Rebuild a container in place: destroy it, wipe the rootfs and unpack a fresh
// copy of the template. This is the LXC equivalent of a QEMU reinstall.
async function rebuildContainer({ vm, entry, onProgress }) {
  if (!lxcAvailable()) {
    throw new Error('LXC is not installed on this node. Run: apt-get install -y lxc lxc-templates');
  }
  remove(vm);
  const dir = containerDir(vm);
  try { fs.rmSync(path.join(dir, 'rootfs'), { recursive: true, force: true }); } catch (_) {}
  fs.mkdirSync(dir, { recursive: true });
  await unpackRootfs(vm, entry, onProgress);
  writeConfig(vm);
  return dir;
}

module.exports = {
  lxcAvailable,
  getLxcOsList,
  findTemplateEntry,
  templateUrl,
  baseDirUrl,
  containerName,
  containerDir,
  lxcArgs,
  createContainer,
  rebuildContainer,
  unpackRootfs,
  ensureTemplate,
  writeConfig,
  rootfsReady,
  isRunning,
  statusOf,
  start,
  stop,
  restart,
  remove,
  liveStats,
  netTotals,
  bootLog,
  clearBootLog,
  resizeDisk,
  bootstrap,
  ensureSshReady,
  dirSize,
  genAgentToken,
  genPassword,
};
