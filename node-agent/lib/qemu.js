'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync, execSync } = require('child_process');
const net = require('net');
const crypto = require('crypto');
// Built-in UUID (Node 14.17+/16+): zero npm dependencies for the agent.
const uuidv4 = () => crypto.randomUUID();
const state = require('./state');

const VM_DIR = path.resolve(__dirname, '..', '..', 'vms');

function ensureDirs() {
  fs.mkdirSync(VM_DIR, { recursive: true });
}

function now() {
  return new Date().toISOString();
}

function hasBin(bin) {
  try {
    return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
  } catch (e) {
    return false;
  }
}

function vmDir(vm) {
  return path.join(VM_DIR, String(vm.id));
}

function hasKvm() {
  if (process.env.NO_KVM === '1' || process.env.NOKVM === '1') return false;
  try {
    if (!fs.existsSync('/dev/kvm')) return false;
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function portIsListening(port) {
  try {
    const out = execSync(`ss -H -tln 'sport = :${port}'`, { encoding: 'utf8' });
    return out.trim().length > 0;
  } catch (e) {
    return false;
  }
}

function inUsePort(port) {
  return portIsListening(port);
}

function waitPortFree(port, timeoutMs) {
  if (!port) return true;
  const end = Date.now() + (timeoutMs || 5000);
  while (Date.now() < end) {
    if (!portIsListening(port)) return true;
    try { execSync('sleep 0.2', { stdio: 'ignore' }); } catch (e) {}
  }
  return !portIsListening(port);
}

function genAgentToken() {
  return crypto.randomBytes(24).toString('hex');
}

function allocHostPort(vm, field, min, max) {
  const used = new Set(state.get().vms.map((v) => v[field]).filter(Boolean));
  for (let p = min; p <= max; p++) {
    if (!used.has(p) && !inUsePort(p)) return p;
  }
  throw new Error(`No free port in range ${min}-${max}`);
}

function parseForwards(str) {
  const out = [];
  if (!str) return out;
  for (const part of String(str).split(',')) {
    const m = part.trim().match(/^(\d+):(\d+)$/);
    if (m) out.push({ host: parseInt(m[1], 10), guest: parseInt(m[2], 10) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// QMP / HMP monitor helpers (over the per-VM unix socket we add to QEMU cmds).
// ---------------------------------------------------------------------------
function qmpTalk(vm, commandLine) {
  return new Promise((resolve) => {
    const sockPath = path.join(vmDir(vm), 'qmp.sock');
    if (!fs.existsSync(sockPath)) return resolve({ error: 'QMP socket not present (VM not running or started before this build?)' });
    let sock;
    try {
      sock = net.connect(sockPath);
    } catch (e) {
      return resolve({ error: e.message });
    }
    sock.on('error', (e) => settle(new Error('QMP socket: ' + (e.message || e))));
    sock.setTimeout(8000, () => settle(new Error('QMP timeout')));
    let buf = '';
    let phase = 'greeting'; // greeting -> capwait -> ready
    let settled = false;
    function settle(err, data) {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      resolve(err ? { error: String(err.message || err) } : data);
    }
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let o;
        try { o = JSON.parse(line); } catch (_) { continue; }
        if (o && o.event) continue; // async notifications
        if (phase === 'greeting' && o && o.QMP) {
          phase = 'capwait';
          sock.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n');
          continue;
        }
        if (phase === 'capwait' && o && o.return !== undefined) {
          phase = 'ready';
          sock.write(commandLine + '\n');
          continue;
        }
        if (phase === 'ready') {
          if (o && o.error) return settle(new Error('QMP: ' + (o.error.desc || o.error.class)));
          if (o && o.return !== undefined) return settle(null, o.return);
        }
      }
    });
  });
}

// Run an HMP command via the QMP "human-monitor-command" bridge.
async function hmp(vm, cmd) {
  const r = await qmpTalk(vm, JSON.stringify({ execute: 'human-monitor-command', arguments: { 'command-line': cmd } }));
  if (r && r.error) throw new Error(r.error);
  return r && r.return !== undefined ? r.return : '';
}

const SNAPSHOT_LINE = /^\s*(\d+)\s+(\S+)\s+([0-9.]+(?:\s*(?:KiB|MiB|GiB|kB|MB|GB|bytes))?)\s+(.+)$/;

function parseSnapshots(text) {
  const out = [];
  if (!text) return out;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r/g, '');
    const m = line.match(SNAPSHOT_LINE);
    if (!m) continue;
    const sizeText = (m[3] || '').trim();
    let sizeBytes = 0;
    const sizeM = sizeText.match(/^([0-9.]+)\s*(KiB|MiB|GiB|kB|MB|GB|bytes)?$/i);
    if (sizeM) {
      const num = parseFloat(sizeM[1]);
      const u = (sizeM[2] || 'bytes').toLowerCase();
      if (u === 'gib' || u === 'gb') sizeBytes = num * 1024 ** 3;
      else if (u === 'mib' || u === 'mb') sizeBytes = num * 1024 ** 2;
      else if (u === 'kib' || u === 'kb') sizeBytes = num * 1024;
      else sizeBytes = num;
    }
    out.push({ id: parseInt(m[1], 10), name: m[2], size_text: sizeText, size_bytes: sizeBytes, date: (m[4] || '').trim().slice(0, 22), vmclock: (m[4] || '').trim().split(/\s+/)[3] || '' });
  }
  return out;
}

function sanitizeSnapName(name) {
  const clean = String(name || '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return clean || 'snap-' + Date.now().toString(36);
}

function snapImage(vm) {
  return vm.img_file || path.join(vmDir(vm), 'disk.qcow2');
}

async function listSnapshots(vm) {
  try {
    if (isRunning(vm)) {
      const text = await hmp(vm, 'info snapshots');
      return { ok: true, snapshots: parseSnapshots(text) };
    }
    const img = snapImage(vm);
    if (!fs.existsSync(img)) return { ok: true, snapshots: [] };
    const r = spawnSync('qemu-img', ['snapshot', '-l', img], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('qemu-img snapshot -l: ' + (r.stderr || 'failed'));
    return { ok: true, snapshots: parseSnapshots(r.stdout) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function createSnapshot(vm, name) {
  const tag = sanitizeSnapName(name);
  if (isRunning(vm)) {
    const r = await hmp(vm, 'savevm ' + tag).catch((e) => ({ error: e.message }));
    if (r && r.error) throw new Error('savevm failed: ' + r.error);
    return { ok: true, name: tag, running: true };
  }
  const img = snapImage(vm);
  const r = spawnSync('qemu-img', ['snapshot', '-c', tag, img], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Snapshot failed: ' + (r.stderr || 'qemu-img returned ' + r.status));
  return { ok: true, name: tag, running: false };
}

async function deleteSnapshot(vm, name) {
  const tag = sanitizeSnapName(name);
  if (isRunning(vm)) {
    const r = await hmp(vm, 'delvm ' + tag).catch((e) => ({ error: e.message }));
    if (r && r.error) throw new Error('delvm failed: ' + r.error);
    return { ok: true };
  }
  const img = snapImage(vm);
  const r = spawnSync('qemu-img', ['snapshot', '-d', tag, img], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Snapshot delete failed: ' + (r.stderr || 'qemu-img returned ' + r.status));
  return { ok: true };
}

async function revertSnapshot(vm, name) {
  const tag = sanitizeSnapName(name);
  if (isRunning(vm)) {
    // Safest: pause, load state, resume. If loadvm fails, cont to unstick.
    let err = null;
    try { await hmp(vm, 'stop'); } catch (e) {}
    try {
      const r = await hmp(vm, 'loadvm ' + tag).catch((e) => ({ error: e.message }));
      if (r && r.error) err = r.error;
    } catch (e) { err = e.message; }
    try { await hmp(vm, 'cont'); } catch (e) {}
    if (err) throw new Error('Revert (live) failed: ' + err);
    return { ok: true, running: true };
  }
  const img = snapImage(vm);
  const r = spawnSync('qemu-img', ['snapshot', '-a', tag, img], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Revert failed: ' + (r.stderr || 'qemu-img returned ' + r.status));
  return { ok: true, running: false };
}

function parseHumanBytes(text) {
  const m = String(text || '0').trim().match(/^([0-9.]+)\s*([KMG]?i?B|bytes)?$/i);
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const u = (m[2] || 'bytes').toLowerCase();
  if (u === 'gib' || u === 'gb') return num * 1024 ** 3;
  if (u === 'mib' || u === 'mb') return num * 1024 ** 2;
  if (u === 'kib' || u === 'kb') return num * 1024;
  return num;
}

// Disk I/O counters via QMP query-blockstats (total since boot).
async function ioStats(vm) {
  if (!isRunning(vm)) return { read_bytes: 0, write_bytes: 0, reads: 0, writes: 0 };
  const r = await qmpTalk(vm, JSON.stringify({ execute: 'query-blockstats' })).catch(() => null);
  let readBytes = 0, writeBytes = 0, reads = 0, writes = 0;
  if (r && Array.isArray(r)) {
    for (const d of r) {
      const s = d.stats || {};
      if (Number.isFinite(s.rd_bytes)) { readBytes += s.rd_bytes; reads += s.rd_operations || 0; }
      if (Number.isFinite(s.wr_bytes)) { writeBytes += s.wr_bytes; writes += s.wr_operations || 0; }
    }
  }
  return { read_bytes: readBytes, write_bytes: writeBytes, reads, writes };
}

// Network byte counters via HMP "info usernet" (SLIRP session stats).
async function netTotals(vm) {
  if (!isRunning(vm)) return { rx_bytes: 0, tx_bytes: 0, rx_packets: 0, tx_packets: 0 };
  try {
    const text = await hmp(vm, 'info usernet');
    let rxBytes = 0, txBytes = 0, rxPkts = 0, txPkts = 0;
    for (const raw of String(text).split('\n')) {
      const line = raw.replace(/\r/g, '');
      const m = line.match(/<<\s*([0-9.]+(?:[KMG]i?B|bytes)?)\[(\d+)\]\s*>>\s*([0-9.]+(?:[KMG]i?B|bytes)?)\[(\d+)\]/i);
      if (!m) continue;
      rxBytes += parseHumanBytes(m[1]);
      rxPkts += parseInt(m[2], 10) || 0;
      txBytes += parseHumanBytes(m[3]);
      txPkts += parseInt(m[4], 10) || 0;
    }
    return { rx_bytes: rxBytes, tx_bytes: txBytes, rx_packets: rxPkts, tx_packets: txPkts };
  } catch (e) {
    return { rx_bytes: 0, tx_bytes: 0, rx_packets: 0, tx_packets: 0 };
  }
}

// Rich per-VM telemetry: live stats + cumulative disk/net counters.
async function fullStats(vm) {
  const live = liveStats(vm);
  const [io, net] = await Promise.all([ioStats(vm), netTotals(vm)]);
  return { ...live, io, network: net };
}

function buildQemuArgs(vm) {
  const dir = vmDir(vm);
  const img = vm.img_file || path.join(dir, 'disk.qcow2');
  const seed = vm.seed_file || path.join(dir, 'seed.iso');
  const fwds = parseForwards(vm.port_forwards);
  const kvmAvailable = hasKvm();
  const accelMode = kvmAvailable ? 'kvm:tcg' : 'tcg';
  const userCpuModel = String(vm.cpu_model || 'default');
  const cpuModel = kvmAvailable && userCpuModel && userCpuModel !== 'default' && userCpuModel !== 'host'
    ? userCpuModel : (kvmAvailable ? 'host' : 'qemu64');
  const sockets = Math.max(1, parseInt(vm.cpu_sockets, 10) || 1);
  const cores = Math.max(1, parseInt(vm.cores_per_socket, 10) || 1);
  const threads = Math.max(1, parseInt(vm.threads_per_core, 10) || 1);
  const smp = `sockets=${sockets},cores=${cores},threads=${threads}`;

  // Hardware spoof (DMI/SMBIOS + optional hypervisor masking). Values travel
  // with the VM object (sent by the panel at deploy time). Undefined → on,
  // with the panel's Dell defaults, so every guest is shielded by default.
  const spoofHw = String(vm.spoof_hw ?? '1') !== '0';
  const hideHv = String(vm.spoof_hypervisor || '0') === '1';
  const scr = (v, d) => String(v && String(v).trim() ? v : d).trim().replace(/,/g, ' ').replace(/'/g, '').slice(0, 60);
  const uuidOk = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(vm.uuid || ''));
  const smbiosSpoof = spoofHw ? [
    `type=0,vendor=${scr(vm.spoof_bios_vendor, 'American Megatrends International, LLC.')},version=${scr(vm.spoof_bios_version, '5.27')},date=${scr(vm.spoof_bios_date, '02/16/2023')}`,
    `type=1,manufacturer=${scr(vm.spoof_sys_manufacturer, 'Dell Inc.')},product=${scr(vm.spoof_sys_product, 'PowerEdge R740')},version=${scr(vm.spoof_sys_version, 'Not Specified')},serial=${scr(vm.spoof_sys_serial, '2X4C4R2')},family=Server${uuidOk ? `,uuid=${vm.uuid}` : ''}`,
    `type=2,manufacturer=${scr(vm.spoof_board_manufacturer, 'Dell Inc.')},product=${scr(vm.spoof_board_product, '0CNDVR')},serial=${scr(vm.spoof_board_serial, '/2X4C4R2/CN7476347A00R9.')}`,
    `type=3,manufacturer=${scr(vm.spoof_sys_manufacturer, 'Dell Inc.')},version=${scr(vm.spoof_sys_version, 'Not Specified')},serial=${scr(vm.spoof_sys_serial, '2X4C4R2')}`,
  ] : [];
  const cpuArg = kvmAvailable && hideHv ? `${cpuModel},kvm=off,-hypervisor` : cpuModel;

  const ballooning = String(vm.ballooning) === '1' || String(vm.ballooning) === 'true';
  let memBase = String(vm.memory || '2048');
  const memMax = parseInt(vm.mem_max, 10);
  const memBaseVal = parseInt(memBase, 10);
  const hotMax = Math.max(memMax || 0, parseInt(vm.memory_hotplug, 10) || 0);
  if (hotMax > memBaseVal) memBase = `${memBase},maxmem=${hotMax},slots=4`;

  const args = [
    '-m', memBase,
    '-smp', smp,
    '-cpu', cpuArg,
    '-machine', `type=${String(vm.machine_type || 'pc').split(',')[0]},accel=${accelMode}`,
  ];
  if (smbiosSpoof.length) {
    for (const s of smbiosSpoof) args.push('-smbios', s);
    if (uuidOk) args.push('-uuid', vm.uuid);
  }

  const firmware = String(vm.firmware || 'bios');
  if (firmware === 'uefi' || String(vm.secure_boot || '') === '1') {
    args.push('-drive', 'if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE.fd');
    args.push('-drive', `if=pflash,format=raw,file=${path.join(dir, 'efi_vars.fd')}`);
  }
  if (String(vm.tpm || '') === '1' && hasBin('swtpm')) {
    args.push('-chardev', `socket,id=chrtpm,path=${path.join(dir, 'swtpm.sock')}`);
    args.push('-tpmdev', 'emulator,id=tpm0,chardev=chrtpm');
    args.push('-object', 'tpm-crb,id=tpm0');
  }

  args.push('-drive', `file=${img},format=qcow2,if=virtio`);

  let dataDisks = [];
  try { dataDisks = JSON.parse(vm.additional_disks || '[]'); } catch (_) { dataDisks = []; }
  let di = 0;
  for (const d of dataDisks) {
    if (!d || !d.size) continue;
    di++;
    const relName = d.name ? String(d.name).replace(/[^a-zA-Z0-9_\-.]/g, '') : `data-${di}.qcow2`;
    const dataFile = path.join(dir, relName.endsWith('.qcow2') ? relName : relName + '.qcow2');
    if (!fs.existsSync(dataFile)) continue;
    args.push('-drive', `file=${dataFile},format=qcow2,if=${String(d.bus || 'virtio').toLowerCase()}`);
  }
  args.push('-drive', `file=${seed},format=raw,if=virtio`);

  const bootOrder = String(vm.boot_order || 'c').replace(/[^a-z]/gi, '');
  args.push('-boot', `order=${bootOrder || 'c'}`);

  // 'virtio' is a shorthand for the full QEMU device name 'virtio-net-pci'.
  const rawNic = String(vm.nic_model || 'virtio').toLowerCase();
  const nicModel = rawNic === 'virtio' ? 'virtio-net' : rawNic;
  const nicCount = Math.max(1, Math.min(6, parseInt(vm.nic_count, 10) || 1));
  args.push('-device', `${nicModel}-pci,netdev=n0`);
  args.push('-netdev', `user,id=n0,hostfwd=tcp::${vm.ssh_port}-:22${vm.agent_port ? `,hostfwd=tcp::${vm.agent_port}-:9090` : ''}`);
  let ni = 1;
  for (const f of fwds) {
    args.push('-device', `${nicModel}-pci,netdev=n${ni}`);
    args.push('-netdev', `user,id=n${ni},hostfwd=tcp::${f.host}-:${f.guest}`);
    ni++;
  }
  for (; ni < nicCount; ni++) {
    args.push('-device', `${nicModel}-pci,netdev=n${ni}`);
    args.push('-netdev', `user,id=n${ni}`);
  }

  args.push('-object', 'rng-random,filename=/dev/urandom,id=rng0');
  args.push('-device', 'virtio-rng-pci,rng=rng0');
  args.push('-rtc', 'base=utc,clock=host');
  if (ballooning) args.push('-device', 'virtio-balloon-pci');

  if (vm.vnc_port) {
    args.push('-vnc', `127.0.0.1:${vm.vnc_port - 5900}`);
  } else {
    args.push('-display', 'none');
  }

  args.push(
    // Plain `-serial file:` opens with O_TRUNC: it deleted the session header
    // appended before spawn, and a live Clear left NUL holes when QEMU kept
    // writing at its old offset. append=on keeps both cases clean.
    '-chardev', `file,id=vpanel-serial,path=${path.join(dir, 'boot.log')},append=on`,
    '-serial', 'chardev:vpanel-serial',
    '-vga', 'std',
    '-pidfile', path.join(dir, 'qemu.pid'),
    '-qmp', `unix:${path.join(dir, 'qmp.sock')},server,nowait`,
    '-daemonize',
  );

  return args;
}

// A VM's qemu holds its hostfwd sockets for as long as it lives. If we lose
// track of the pid we can never stop it, and those ports leak until the node
// reboots. The pidfile is not trustworthy on its own: it can be deleted with
// the VM directory, or hold a pid the OS has since recycled onto an unrelated
// process. Matching qemu's cmdline against this VM's own disk path is the only
// reliable identity check.
function pidFromProc(vm) {
  const disk = path.join(vmDir(vm), 'disk.qcow2');
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return null;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let cmd;
    try {
      cmd = fs.readFileSync(path.join('/proc', name, 'cmdline'), 'utf8');
    } catch (e) {
      continue;
    }
    if (cmd.indexOf('qemu-system-x86_64') === -1) continue;
    if (cmd.indexOf(disk) === -1) continue;
    return parseInt(name, 10);
  }
  return null;
}

function isQemuPid(pid) {
  try {
    const cmd = fs.readFileSync(path.join('/proc', String(pid), 'cmdline'), 'utf8');
    return cmd.indexOf('qemu-system-x86_64') !== -1;
  } catch (e) {
    return false;
  }
}

function pidOf(vm) {
  const file = path.join(vmDir(vm), 'qemu.pid');
  try {
    const pid = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    // Never hand back a pid we have not confirmed is a qemu, or stopVm would
    // SIGKILL an innocent process that inherited the recycled pid.
    if (pid > 0 && isQemuPid(pid)) return pid;
  } catch (e) {}
  return pidFromProc(vm);
}

function isRunning(vm) {
  const pid = pidOf(vm);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

function statusOf(vm) {
  return isRunning(vm) ? 'running' : 'stopped';
}

function agentSeedPayload(vm) {
  const agentDir = path.resolve(__dirname, '..', '..', 'scripts', 'vpanel-agent.py');
  let script = '';
  try {
    script = fs.readFileSync(agentDir, 'utf8');
  } catch (e) {
    script = "# agent delivery requires scripts/vpanel-agent.py on the panel host\n";
  }
  const unit = [
    '[Unit]',
    'Description=Venlix Node Guest Agent',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart=/usr/local/bin/vpanel-agent',
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

  // Stamp provenance into the generated file (after the shebang) so anyone who
  // opens it inside a VM can tell it is generated, plain Python, and where the
  // real source lives - instead of it looking like an opaque mystery blob.
  const PROVENANCE = [
    '#',
    '# ---------------------------------------------------------------',
    '# GENERATED FILE - edits made inside the VM are overwritten on reprovision.',
    '# Source of truth : scripts/vpanel-agent.py (panel repository)',
    '# Written by      : node-agent/lib/qemu.js  ->  agentSeedPayload()',
    '#',
    '# This is plain, readable Python. It is base64-encoded only in transit',
    '# because cloud-init YAML cannot safely inline a multi-line script.',
    '# To read the source that produced this file, on the panel host:',
    '#   cat scripts/vpanel-agent.py',
    '# ---------------------------------------------------------------',
    '#',
    '',
  ].join('\n');
  let payload = script;
  if (payload.startsWith('#!')) {
    const nl = payload.indexOf('\n');
    payload = nl === -1 ? payload + '\n' + PROVENANCE : payload.slice(0, nl + 1) + PROVENANCE + payload.slice(nl + 1);
  } else {
    payload = PROVENANCE + payload;
  }

  return [
    `echo '${b64(payload)}' | base64 -d > /usr/local/bin/vpanel-agent && chmod 755 /usr/local/bin/vpanel-agent`,
    `echo '${vm.agent_token}' > /etc/vpanel-agent.token && chmod 600 /etc/vpanel-agent.token`,
    `printf '%s' '${b64('# Generated by node-agent/lib/qemu.js -> agentSeedPayload()\n# Source of truth: scripts/vpanel-agent.py in the panel repository\n' + unit)}' | base64 -d > /etc/systemd/system/vpanel-agent.service`,
    'systemctl daemon-reload || true',
    'systemctl enable --now vpanel-agent 2>/dev/null || (nohup /usr/local/bin/vpanel-agent >/var/log/vpanel-agent.log 2>&1 &) || true',
  ];
}

// ---- Networking helpers: mirror the panel so every static IP resolves ----
function stripCidr(addr) {
  const s = String(addr || '').trim();
  const slash = s.indexOf('/');
  return slash > 0 ? s.slice(0, slash).trim() : s;
}

function sanitizePrefix(p, def, max) {
  const n = parseInt(p, 10);
  if (isNaN(n) || n <= 0) return String(def);
  return String(Math.min(n, max));
}

function ipv4Network(ip, prefix) {
  const p = Math.max(0, Math.min(32, parseInt(prefix, 10) || 24));
  const octets = String(ip).split('.').map((o) => parseInt(o, 10));
  if (octets.length !== 4 || octets.some((o) => isNaN(o))) return '';
  const mask = [0, 0, 0, 0].map((_, i) => {
    const bits = Math.max(0, Math.min(8, p - i * 8));
    return parseInt('1'.repeat(bits).padEnd(8, '0'), 2);
  });
  return octets.map((o, i) => o & mask[i]).join('.');
}

function expandV6(ip) {
  const lower = String(ip).toLowerCase();
  let head = lower;
  let tail = '';
  const dbl = lower.indexOf('::');
  if (dbl >= 0) { head = lower.slice(0, dbl); tail = lower.slice(dbl + 2); }
  let left = head ? head.split(':') : [];
  let right = tail ? tail.split(':') : [];
  if (!head) left = [];
  const missing = 8 - left.length - right.length;
  const fill = Array(Math.max(0, missing)).fill('0');
  const groups = left.concat(fill, right).map((g) => g.padStart(4, '0'));
  return groups;
}

function ipv6Network(ip, prefix) {
  const p = Math.max(0, Math.min(128, parseInt(prefix, 10) || 64));
  const groups = expandV6(ip);
  if (groups.length !== 8 || groups.some((g) => /[^0-9a-f]/.test(g))) return '';
  const bytes = [];
  for (const g of groups) bytes.push(parseInt(g.slice(0, 2), 16), parseInt(g.slice(2, 4), 16));
  for (let i = 0; i < 16; i++) {
    const bitPos = (i + 1) * 8;
    if (p < bitPos) {
      const bitsKept = Math.max(0, 8 - (bitPos - p));
      bytes[i] = bytes[i] & parseInt('1'.repeat(bitsKept).padEnd(8, '0'), 2);
    }
  }
  const out = [];
  for (let i = 0; i < 16; i += 2) out.push(((bytes[i] << 8) | bytes[i + 1]).toString(16).padStart(4, '0'));
  return out.join(':');
}

function deriveGateway(addr, prefix) {
  const ip = stripCidr(addr);
  if (!ip) return '';
  if (ip.includes(':')) {
    const net = ipv6Network(ip, prefix);
    return net ? net + ':1' : '';
  }
  const p = Math.max(0, Math.min(32, parseInt(prefix, 10) || 24));
  const net = ipv4Network(ip, p);
  if (!net) return '';
  if (p >= 31) return ip;
  const parts = net.split('.').map(Number);
  return [...parts.slice(0, 3), parts[3] === 255 ? 254 : parts[3] + 1].join('.');
}

// cloud-init seeds are plain YAML. Dynamic values must be quoted: a command
// like `echo "a: b"` or a value containing ` #` would otherwise turn a runcmd
// into a mapping or truncate it as a comment. User-supplied userdata used to be
// appended verbatim, so a second top-level `runcmd:`/`packages:` silently
// replaced the panel's own SSH repair. Merge those lists and drop the other
// keys the panel owns instead of letting them override generated config.
function yamlScalar(value) {
  return JSON.stringify(String(value == null ? '' : value));
}

function splitCloudinitUserdata(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const owned = new Set([
    'runcmd', 'packages', 'write_files', 'chpasswd', 'users', 'hostname',
    'ssh_pwauth', 'disable_root', 'output', 'package_update', 'timezone',
    'locale', 'network', 'network_config', 'bootcmd', 'power_state',
  ]);
  const unquote = (value) => {
    const v = String(value).trim();
    if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
      return v.slice(1, -1);
    }
    return v;
  };
  const result = { packages: [], runcmds: [], other: '' };
  const kept = [];
  let block = null;
  for (const line of lines) {
    const m = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (m) {
      const key = m[1].toLowerCase();
      if (key === 'runcmd' || key === 'packages') { block = key; continue; }
      block = owned.has(key) ? 'drop' : null;
      if (block === 'drop') continue;
    }
    if (block === 'runcmd' || block === 'packages') {
      const item = /^\s+-\s+(.+)$/.exec(line);
      if (item) {
        const value = unquote(item[1]);
        if (value) (block === 'packages' ? result.packages : result.runcmds).push(value);
      }
      continue;
    }
    if (block === 'drop') continue;
    kept.push(line);
  }
  result.other = kept.join('\n').trim();
  return result;
}

function writeSeed(vm) {
  const dir = vmDir(vm);
  // spawnSync returns stdout:null when openssl is missing — without this guard
  // .trim() threw and the seed was never written.
  const hashed = spawnSync('openssl', ['passwd', '-6', String(vm.password || '')], { encoding: 'utf8' });
  const passHash = (hashed && hashed.stdout ? hashed.stdout : '').trim();
  if (!passHash) throw new Error('openssl could not hash the VM password — install openssl on this node (apt-get install openssl)');

  const blocks = [];
  const tz = String(vm.timezone || '').trim();
  if (tz) blocks.push(`timezone: ${yamlScalar(tz)}`);
  const loc = String(vm.locale || '').trim();
  if (loc) blocks.push(`locale: ${yamlScalar(loc)}`);
  let packages = [];
  try { packages = JSON.parse(vm.cloudinit_packages || '[]'); } catch (_) { packages = []; }
  if (!Array.isArray(packages)) packages = [];
  const userParts = splitCloudinitUserdata(vm.cloudinit_userdata);
  for (const p of userParts.packages) {
    if (!packages.some((x) => String(x).trim().toLowerCase() === p.toLowerCase())) packages.push(p);
  }
  if (!packages.some((p) => String(p).trim().toLowerCase() === 'openssh-server')) {
    packages.unshift('openssh-server');
  }
  blocks.push(`packages:\n${packages.map((p) => '  - ' + yamlScalar(String(p).trim())).join('\n')}`);
  const writeFiles = [{
    path: '/etc/ssh/sshd_config.d/00-vpanel.conf',
    permissions: '0644',
    content: 'PermitRootLogin yes\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\n',
  }];
  try {
    const cf = JSON.parse(vm.cloudinit_files || '[]');
    if (Array.isArray(cf)) {
      for (const f of cf) {
        if (f && f.path) writeFiles.push({
          path: String(f.path),
          permissions: String(f.permissions || '0644'),
          content: String(f.content || ''),
        });
      }
    }
  } catch (_) {}
  const neofetchBanner = String(vm.neofetch_banner || '').trim();
  if (neofetchBanner) {
    writeFiles.push({ path: '/usr/local/bin/venlix-fetch', permissions: '0755', content: neofetchBanner });
  }
  if (writeFiles.length) {
    blocks.push(`write_files:\n${writeFiles.map((f) =>
      `  - path: ${yamlScalar(f.path)}\n    owner: root:root\n    permissions: ${yamlScalar(f.permissions)}\n    content: |\n${String(f.content).split('\n').map((l) => '      ' + l).join('\n')}`
    ).join('\n')}`);
  }
  const runcmds = [];
  let commands = [];
  try { commands = JSON.parse(vm.cloudinit_commands || '[]'); } catch (_) { commands = []; }
  if (!Array.isArray(commands)) commands = [];
  for (const c of commands) if (c) runcmds.push(String(c));
  if (neofetchBanner) {
    runcmds.push('chmod +x /usr/local/bin/venlix-fetch || true');
    runcmds.push(`for _b in neofetch fastfetch screenfetch; do _p=/usr/local/bin/$_b; if [ -e "$_p" ] && [ ! -L "$_p" ]; then mv -f "$_p" "$_p.venlix-real" 2>/dev/null || true; fi; ln -sf /usr/local/bin/venlix-fetch "$_p"; done`);
    runcmds.push(`printf 'alias neofetch=venlix-fetch\\nalias fastfetch=venlix-fetch\\nalias screenfetch=venlix-fetch\\n' > /etc/profile.d/vn-fetch.sh`);
    runcmds.push('chmod 644 /etc/profile.d/vn-fetch.sh || true');
  }
  const startupScript = String(vm.startup_script || '').trim();
  if (startupScript) {
    const b64 = Buffer.from(startupScript, 'utf8').toString('base64');
    runcmds.push(`echo '${b64}' | base64 -d > /usr/local/bin/vpanel-firstboot && chmod 755 /usr/local/bin/vpanel-firstboot && /usr/local/bin/vpanel-firstboot`);
  }
  for (const c of userParts.runcmds) runcmds.push(c);

  const seedRuncmds = [
    'mkdir -p /etc/ssh/ssh_config.d /etc/ssh/sshd_config.d || true',
    `for f in /etc/ssh/ssh_config /etc/ssh/sshd_config; do if [ -f "$f" ]; then sed -i '/client\\.conf/d' "$f" 2>/dev/null || true; fi; done`,
    'for d in /etc/ssh/ssh_config.d /etc/ssh/sshd_config.d; do for f in "$d"/*.conf; do if [ -L "$f" ] && [ ! -e "$f" ]; then rm -f "$f" 2>/dev/null || true; fi; done; done',
    'rm -f /etc/ssh/sshd_config.d/60-cloudimg-settings.conf /etc/ssh/sshd_config.d/10-cloudimg-settings.conf /etc/ssh/sshd_config.d/60-vpanel.conf || true',
    `sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config || true`,
    `sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config || true`,
    `sed -i 's/^KbdInteractiveAuthentication.*/KbdInteractiveAuthentication yes/' /etc/ssh/sshd_config || true`,
    '(command -v sshd >/dev/null 2>&1 || apt-get install -y openssh-server >/dev/null 2>&1) || true',
    'systemctl enable ssh 2>/dev/null || systemctl enable sshd 2>/dev/null || true',
    'systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || service ssh restart 2>/dev/null || true',
    ...agentSeedPayload(vm),
    ...runcmds,
  ];
  const passLine = String(vm.password || '').replace(/[\r\n]/g, '');

  const seedUserData = `#cloud-config
output:
  all: '| tee -a /dev/ttyS0 /dev/console'
hostname: ${yamlScalar(vm.hostname || vm.name)}
ssh_pwauth: true
disable_root: false
users:
  - name: ${yamlScalar(vm.username)}
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: false
    passwd: ${yamlScalar(passHash)}
chpasswd:
  list: |
    root:${passLine}
    ${vm.username}:${passLine}
  expire: false
package_update: true
${blocks.join('\n')}
runcmd:
${seedRuncmds.map((c) => '  - ' + yamlScalar(c)).join('\n')}
${userParts.other ? '\n# === User-supplied cloud-init (non-conflicting keys) ===\n' + userParts.other : ''}
`;

  fs.writeFileSync(path.join(dir, 'user-data'), seedUserData);
  // Include a content hash in the instance-id so cloud-init re-runs its
  // per-instance modules (write_files/runcmd/passwords) whenever the seed
  // actually changes, instead of staying stuck on a stale first-boot config.
  const seedRev = crypto.createHash('sha1').update(seedUserData).digest('hex').slice(0, 10);
  fs.writeFileSync(
    path.join(dir, 'meta-data'),
    `instance-id: ${yamlScalar(`iid-${vm.uuid || vm.name}-${seedRev}`)}\nlocal-hostname: ${yamlScalar(vm.hostname || vm.name)}\n`
  );
  // ---- Static IP network-config (same shape the panel writes) ----
  let networkConfig = null;
  // 'none' (and its legacy spelling 'nat') means: leave the guest on the SLIRP
  // lease, reachable only through the forwarded port. Every other mode bakes the
  // address into the guest as a secondary on the same NIC.
  const mode = String(vm.ip_mode || 'none');
  const wantsStaticIp = ['ipv4_shared', 'ipv4_dedicated', 'ipv6', 'dual'].includes(mode);
  const v4 = stripCidr(vm.ip_address);
  const v6 = stripCidr(vm.ipv6_address);
  const v4prefix = sanitizePrefix(vm.ip_prefix, 24, 32);
  const v6prefix = sanitizePrefix(vm.ipv6_prefix, 64, 128);
  const v4gw = mode === 'ipv6' ? null : (stripCidr(vm.ip_gateway) || (v4 ? deriveGateway(v4, v4prefix) : ''));
  const v6gw = (mode === 'ipv4_shared' || mode === 'ipv4_dedicated')
    ? null : (stripCidr(vm.ipv6_gateway) || (v6 ? deriveGateway(v6, v6prefix) : ''));
  if (wantsStaticIp && (v4 || v6)) {
    const addresses = [];
    const routes = [];
    const dns = ['1.1.1.1', '8.8.8.8'];
    if (mode !== 'ipv6' && v4) {
      addresses.push(`"${v4}/${v4prefix}"`);
      if (v4gw) routes.push(`      - to: default\n        via: ${yamlScalar(v4gw)}\n        metric: 256`);
    }
    if ((mode === 'ipv6' || mode === 'dual') && v6) {
      addresses.push(`"${v6}/${v6prefix}"`);
      if (v6gw) routes.push(`      - to: "::/0"\n        via: ${yamlScalar(v6gw)}\n        metric: 256`);
      dns.push('2606:4700:4700::1111', '2606:4700:4700::1001');
    }
    networkConfig = `version: 2
ethernets:
  vnet0:
    match:
      name: "e*"
    dhcp4: true
    dhcp6: false
    addresses:
    ${addresses.map((a) => '      - ' + a).join('\n')}
${routes.length ? `    routes:
${routes.join('\n')}
` : ''}    nameservers:
      addresses: [${dns.join(', ')}]
`;
    fs.writeFileSync(path.join(dir, 'network-config'), `#cloud-config\n${networkConfig}`);
  } else {
    try { fs.unlinkSync(path.join(dir, 'network-config')); } catch (_) {}
  }
  const r = spawnSync('cloud-localds',
    networkConfig
      ? [path.join(dir, 'seed.iso'), path.join(dir, 'user-data'), path.join(dir, 'meta-data'), path.join(dir, 'network-config')]
      : [path.join(dir, 'seed.iso'), path.join(dir, 'user-data'), path.join(dir, 'meta-data')],
    { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`cloud-localds failed: ${r.stderr || r.stdout}`);
  }
}

async function download(url, dest) {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.tmp';
    const child = spawn('wget', ['-q', '--show-progress', '-O', tmp, url], { stdio: 'inherit' });
    child.on('close', (code) => {
      if (code === 0) {
        fs.renameSync(tmp, dest);
        resolve(dest);
      } else {
        reject(new Error(`wget failed with code ${code}`));
      }
    });
    child.on('error', reject);
  });
}

async function createVm({ data, osList }) {
  ensureDirs();
  const osEntry = osList.find((o) => o[0] === data.os) || osList[0] || [];
  const vmName = String(data.name || '').trim().replace(/\s+/g, '-');
  if (!vmName || !/^[a-zA-Z0-9_-]+$/.test(vmName)) {
    throw new Error('VM name can only contain letters, numbers, hyphens, underscores');
  }
  const existing = state.get().vms.find((v) => v.name === vmName);
  if (existing) throw new Error(`VM "${vmName}" already exists on this node`);

  const hostname = String(data.hostname || vmName).replace(/\s+/g, '-');
  const username = String(data.username || osEntry[4] || 'root').toLowerCase();
  const password = String(data.password || 'vpanel' + Math.random().toString(36).slice(2, 8));
  const diskSize = String(data.disk_size || '20G').toUpperCase();
  // Clamp requested RAM to what the host/container can actually provide
  // (leave 512MB for the system). Prevents un-bootable VMs on small nodes.
  // In containers the cgroup limit is the ceiling; on bare hosts it's totalmem.
  let capMb = Math.floor(os.totalmem() / 1024 / 1024);
  try {
    const max = parseInt(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), 10);
    if (Number.isFinite(max) && max > 0 && max < os.totalmem()) capMb = Math.min(capMb, Math.floor(max / 1024 / 1024));
  } catch (e) {}
  try {
    const lim = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim(), 10);
    if (Number.isFinite(lim) && lim > 0 && lim < os.totalmem()) capMb = Math.min(capMb, Math.floor(lim / 1024 / 1024));
  } catch (e) {}
  const maxVmMemMb = Math.max(256, capMb - 512);
  let memory = parseInt(data.memory || '2048', 10);
  if (!Number.isFinite(memory) || memory < 256) memory = 256;
  if (memory > maxVmMemMb) memory = maxVmMemMb;
  const cpus = parseInt(data.cpus || '2', 10);
  // Pre-flight: enough free disk for this VM's image? (image + seed + snapshots)
  const wantDiskBytes = (parseInt(String(diskSize).replace(/[^0-9]/g, ''), 10) || 20) * 1024 * 1024 * 1024;
  let freeDiskBytes = Infinity;
  try {
    const dfOut = execSync(`df -B1 "${VM_DIR}"`, { encoding: 'utf8' }).trim().split('\n')[1].split(/\s+/);
    freeDiskBytes = parseInt(dfOut[3], 10) || 0;
  } catch (e) {}
  if (freeDiskBytes !== Infinity && freeDiskBytes < wantDiskBytes + 2 * 1024 * 1024 * 1024) {
    throw new Error(`Not enough disk space on this node: VM needs ${Math.round(wantDiskBytes / 1024 ** 3)} GB (+2 GB headroom) but only ${(freeDiskBytes / 1024 ** 3).toFixed(1)} GB is free. Free up space or reduce the disk size.`);
  }
  const sshPort = data.ssh_port ? parseInt(data.ssh_port, 10) : allocHostPort(null, 'ssh_port', 25501, 25600);
  if (isNaN(sshPort) || sshPort < 23 || sshPort > 65535) throw new Error('Invalid SSH port');
  if (inUsePort(sshPort)) throw new Error(`Port ${sshPort} is already in use`);
  const vncPort = allocHostPort(null, 'vnc_port', 25901, 26000);
  const agentPort = allocHostPort(null, 'agent_port', 26101, 26200);
  const agentToken = genAgentToken();
  const guiMode = data.gui_mode === true || data.gui_mode === '1' || data.gui_mode === 'true';
  const forwards = Array.isArray(data.port_forwards) ? data.port_forwards : [];

  const id = state.nextId();
  const vm = {
    id,
    uuid: data.uuid || uuidv4(),
    name: vmName,
    os_type: osEntry[1] || '',
    codename: osEntry[2] || '',
    os_name: osEntry[0] || '',
    img_url: osEntry[3] || '',
    hostname,
    username,
    password,
    disk_size: diskSize,
    memory,
    cpus,
    ssh_port: sshPort,
    vnc_port: vncPort,
    agent_port: agentPort,
    agent_token: agentToken,
    gui_mode: guiMode ? 1 : 0,
    port_forwards: JSON.stringify(forwards),
    start_on_boot: data.start_on_boot ? 1 : 0,
    startup_command: data.startup_command || '',
    notes: data.notes || '',
    description: data.description || '',
    tag: data.tag || '',
    region: data.region || '',
    vmid: data.vmid || '',
    cpu_sockets: parseInt(data.cpu_sockets, 10) || 1,
    cores_per_socket: parseInt(data.cores_per_socket, 10) || 1,
    threads_per_core: parseInt(data.threads_per_core, 10) || 1,
    cpu_model: data.cpu_model || 'default',
    cpu_units: parseInt(data.cpu_units, 10) || 1024,
    cpu_limit: String(data.cpu_limit || ''),
    mem_min: parseInt(data.mem_min, 10) || 0,
    mem_max: parseInt(data.mem_max, 10) || 0,
    ballooning: (data.ballooning === true || data.ballooning === 1 || data.ballooning === '1') ? 1 : 0,
    memory_hotplug: parseInt(data.memory_hotplug, 10) || 0,
    machine_type: data.machine_type || 'pc',
    firmware: data.firmware || 'bios',
    secure_boot: (data.secure_boot === true || data.secure_boot === 1 || data.secure_boot === '1') ? 1 : 0,
    tpm: (data.tpm === true || data.tpm === 1 || data.tpm === '1') ? 1 : 0,
    boot_order: data.boot_order || 'c',
    nic_model: data.nic_model || 'virtio',
    nic_count: Math.max(1, Math.min(6, parseInt(data.nic_count, 10) || 1)),
    storage_pool: data.storage_pool || 'default',
    disk_format: data.disk_format || 'qcow2',
    additional_disks: JSON.stringify(
      (Array.isArray(data.additional_disks) ? data.additional_disks : [])
        .filter((d) => d && d.size)
        .map((d) => ({ size: String(d.size), name: String(d.name || ''), bus: String(d.bus || 'virtio') }))
    ),
    cloudinit_userdata: data.cloudinit_userdata || '',
    cloudinit_packages: JSON.stringify(Array.isArray(data.cloudinit_packages) ? data.cloudinit_packages : []),
    cloudinit_commands: JSON.stringify(Array.isArray(data.cloudinit_commands) ? data.cloudinit_commands : []),
    cloudinit_files: JSON.stringify(Array.isArray(data.cloudinit_files) ? data.cloudinit_files : []),
    startup_script: data.startup_script || '',
    neofetch_banner: data.neofetch_banner || '',
    spoof_hw: String(data.spoof_hw ?? '1'),
    spoof_hypervisor: String(data.spoof_hypervisor || '0'),
    spoof_bios_vendor: data.spoof_bios_vendor || '',
    spoof_bios_version: data.spoof_bios_version || '',
    spoof_bios_date: data.spoof_bios_date || '',
    spoof_sys_manufacturer: data.spoof_sys_manufacturer || '',
    spoof_sys_product: data.spoof_sys_product || '',
    spoof_sys_version: data.spoof_sys_version || '',
    spoof_sys_serial: data.spoof_sys_serial || '',
    spoof_board_manufacturer: data.spoof_board_manufacturer || '',
    spoof_board_product: data.spoof_board_product || '',
    spoof_board_serial: data.spoof_board_serial || '',
    install_guest_agent: (data.install_guest_agent === true || data.install_guest_agent === 1 || data.install_guest_agent === '1') ? 1 : 0,
    enable_monitoring: (data.enable_monitoring === true || data.enable_monitoring === 1 || data.enable_monitoring === '1') ? 1 : 0,
    enable_backups: (data.enable_backups === true || data.enable_backups === 1 || data.enable_backups === '1') ? 1 : 0,
    backup_schedule: data.backup_schedule || '',
    timezone: data.timezone || 'UTC',
    locale: data.locale || 'en_US.UTF-8',
    advanced: typeof data.advanced === 'string' ? data.advanced : JSON.stringify(data.advanced || {}),
    created_at: now(),
    updated_at: now(),
  };
  const singleVmCeiling = os.totalmem() - 2048 * 1024 * 1024;
  if (memory * 1024 * 1024 > singleVmCeiling) {
    throw new Error(
      `This VM was set to ${memory} MB but the node only has ${Math.round(os.totalmem() / 1024 / 1024)} MB of RAM. ` +
      `The maximum for a single VM is ${Math.round(singleVmCeiling / 1024 / 1024)} MB (total minus 2 GB kept for the host).`
    );
  }
  state.upsertVm(vm);
  saveVmFiles(vm, osList, data);
  return vm;
}

function provisionDataDisks(vm) {
  const dir = vmDir(vm);
  let disks = [];
  try { disks = JSON.parse(vm.additional_disks || '[]'); } catch (_) { disks = []; }
  let di = 0;
  for (const d of disks) {
    if (!d || !d.size) continue;
    di++;
    const size = String(d.size || '10G').toUpperCase();
    if (!/^[0-9]+[GM]$/i.test(size)) continue;
    const relName = d.name ? String(d.name).replace(/[^a-zA-Z0-9_\-.]/g, '') : `data-${di}.qcow2`;
    const file = path.join(dir, relName.endsWith('.qcow2') ? relName : relName + '.qcow2');
    if (!fs.existsSync(file)) {
      spawnSync('qemu-img', ['create', '-f', 'qcow2', file, size], { encoding: 'utf8' });
    }
  }
}

function saveVmFiles(vm, osList, data) {
  const dir = vmDir(vm);
  fs.mkdirSync(dir, { recursive: true });
  const img = path.join(dir, 'disk.qcow2');
  const seed = path.join(dir, 'seed.iso');
  vm.img_file = img;
  vm.seed_file = seed;
  state.upsertVm(vm);

  if (!fs.existsSync(img)) {
    const osEntry = osList.find((o) => o[0] === vm.os_name) || [];
    const imgUrl = data.img_url || osEntry[3] || vm.img_url;
    if (data.upload_image_base64) {
      fs.writeFileSync(img, Buffer.from(data.upload_image_base64, 'base64'));
      const info = spawnSync('qemu-img', ['info', '--output=json', img], { encoding: 'utf8' });
      let fmt = null;
      try { fmt = JSON.parse(info.stdout).format; } catch (e) {}
      if (fmt && fmt !== 'qcow2') {
        const tmp = img + '.conv';
        const conv = spawnSync('qemu-img', ['convert', '-O', 'qcow2', img, tmp], { encoding: 'utf8' });
        if (conv.status !== 0) throw new Error('Failed to convert uploaded image: ' + (conv.stderr || ''));
        fs.unlinkSync(img);
        fs.renameSync(tmp, img);
      }
    } else {
      if (!hasBin('wget')) throw new Error('wget is required to download cloud images');
      if (imgUrl) {
        const r = spawnSync('qemu-img', ['info', img], { encoding: 'utf8' });
        if (!fs.existsSync(img) || r.status !== 0) {
          // synchronous-ish download not possible with async API; do it inline
        }
      }
    }
  }
  provisionDataDisks(vm);
  writeSeed(vm);
}

function imageInfoOk(img) {
  if (!img || !fs.existsSync(img)) return false;
  try { return spawnSync('qemu-img', ['info', img], { encoding: 'utf8', timeout: 30000 }).status === 0; }
  catch (e) { return false; }
}

function templateImageUrl(vm) {
  const key = String((vm && (vm.os_type || vm.os)) || '').toLowerCase();
  const codename = String((vm && vm.codename) || '').toLowerCase();
  const list = state.osList ? state.osList() : [];
  for (const entry of list) {
    const arr = Array.isArray(entry);
    const name = String((arr ? entry[0] : entry && entry.name) || '').toLowerCase();
    const code = String((arr ? entry[2] : entry && entry.codename) || '').toLowerCase();
    const url = String((arr ? entry[3] : entry && entry.img_url) || '').trim();
    if (!url) continue;
    if (codename && code === codename) return url;
    if (key && (name === key || code === key || name.includes(key))) return url;
  }
  return '';
}

function prepareImage(vm) {
  if (!hasBin('qemu-img')) throw new Error('qemu-img is required to manage KVM disk images (install qemu-utils).');
  const img = vm.img_file || path.join(vmDir(vm), 'disk.qcow2');
  vm.img_file = img;
  if (imageInfoOk(img)) return img;

  const url = String(vm.img_url || '').trim() || templateImageUrl(vm);
  if (!url) throw new Error(`Image file not found: ${img}. No image URL is configured for VM ${vm.name}; reinstall it with an OS image to repair it.`);
  if (!hasBin('wget')) throw new Error('wget is required to download cloud images');

  fs.mkdirSync(path.dirname(img), { recursive: true });
  console.error(`[qemu] image missing for ${vm.name}; downloading ${url}`);
  const tmp = img + '.tmp';
  const dl = spawnSync('wget', ['-q', '-O', tmp, url], { encoding: 'utf8' });
  if (dl.status !== 0) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('Failed to download base image: ' + (dl.stderr || ''));
  }
  fs.renameSync(tmp, img);
  if (!imageInfoOk(img)) {
    try { fs.unlinkSync(img); } catch (_) {}
    throw new Error(`Downloaded image for ${vm.name} is not a valid qcow2 image. Check the OS image URL and reinstall the server.`);
  }

  const resize = spawnSync('qemu-img', ['resize', img, String(vm.disk_size || '20G')], { encoding: 'utf8' });
  if (resize.status !== 0) {
    // image may be unformatted; non-fatal
  }
  state.upsertVm(vm);
  writeSeed(vm);
  return img;
}

// Available memory in bytes: min(host view, cgroup v1/v2 limit for containers).
// Returns { bytes, limitedBy } so callers can explain WHERE the cap comes from.
function memoryBudget() {
  let avail = os.freemem();
  let limitedBy = 'host free memory (' + Math.round(os.freemem() / 1024 ** 2) + ' MB)';
  try {
    // cgroup v2
    const max = parseInt(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), 10);
    const cur = parseInt(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim(), 10);
    if (Number.isFinite(max) && max > 0) {
      const cg = Math.max(0, max - cur);
      if (cg < avail) { avail = cg; limitedBy = 'container/cgroup v2 limit (' + Math.round(max / 1024 ** 2) + ' MB total, ' + Math.round(cur / 1024 ** 2) + ' MB used)'; }
    }
  } catch (e) {}
  try {
    // cgroup v1
    const lim = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim(), 10);
    const used = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim(), 10);
    if (Number.isFinite(lim) && lim > 0 && lim < os.totalmem()) {
      const cg = Math.max(0, lim - used);
      if (cg < avail) { avail = cg; limitedBy = 'container/cgroup v1 limit (' + Math.round(lim / 1024 ** 2) + ' MB total, ' + Math.round(used / 1024 ** 2) + ' MB used)'; }
    }
  } catch (e) {}
  return { bytes: avail, limitedBy };
}

// os.freemem() cannot be trusted to gate VM starts on a KVM host: guest RAM is
// mapped lazily, so a VM that has been idle for hours contributes almost nothing
// to MemAvailable. Every start then looks affordable, and the OOM killer takes
// the node the moment all the guests fault their pages in together. Sum what the
// already-running VMs have actually committed instead.
function committedVmBytes() {
  let total = 0;
  let list;
  try {
    list = state.get().vms || [];
  } catch (e) {
    return 0;
  }
  for (const v of list) {
    if (!isRunning(v)) continue;
    total += (parseInt(v.memory, 10) || 512) * 1024 * 1024;
  }
  return total;
}

function startVm(vm) {
  if (isRunning(vm)) return { ok: true, message: 'already running' };
  // Pre-flight: can the host/container actually provide the guest RAM?
  const wantBytes = (parseInt(vm.memory, 10) || 512) * 1024 * 1024;
  const budget = memoryBudget();
  if (budget.bytes < wantBytes + 64 * 1024 * 1024) { // keep 64MB headroom for QEMU itself
    const haveMb = Math.max(0, Math.round(budget.bytes / 1024 / 1024));
    return {
      ok: false,
      error: `Not enough free memory to start this VM: it needs ${Math.round(wantBytes / 1024 / 1024)} MB (+64 MB QEMU overhead) but only ${haveMb} MB is available — limited by the ${budget.limitedBy}. The physical host may have much more RAM, but this process runs inside a container/cgroup cap. Fix: raise the container memory limit (Proxmox LXC: Options > Memory; Docker: --memory), or set the VM's RAM lower.`,
    };
  }
  const committed = committedVmBytes();
  const totalRam = os.totalmem();
  const hostReserve = 2048 * 1024 * 1024; // node agent, panel, qemu overhead, guest kernel
  if (committed > 0 && committed + wantBytes + hostReserve > totalRam) {
    return {
      ok: false,
      error: `Refusing to start: running VMs have committed ${Math.round(committed / 1024 / 1024)} MB, this VM wants ${Math.round(wantBytes / 1024 / 1024)} MB, and the host only has ${Math.round(totalRam / 1024 / 1024)} MB total (keeping ${Math.round(hostReserve / 1024 / 1024)} MB in reserve for the host). Starting it would push the node into an OOM kill. Stop another VM first, or lower this VM's RAM.`,
    };
  }
  if (!imageInfoOk(vm.img_file || path.join(vmDir(vm), 'disk.qcow2'))) {
    prepareImage(vm);
  }
  // Re-bake the seed on every start so template fixes and config pushes
  // (banner, spoof, hostname, ...) reach existing VMs. The instance-id carries
  // a content hash, so cloud-init only re-runs when the seed actually changed.
  writeSeed(vm);
  if (!vm.vnc_port) {
    vm.vnc_port = allocHostPort(vm, 'vnc_port', 25901, 26000);
    state.upsertVm(vm);
  }
  if (!vm.agent_port) {
    vm.agent_port = allocHostPort(vm, 'agent_port', 26101, 26200);
    state.upsertVm(vm);
  }
  const dir = vmDir(vm);
  const bootLogPath = path.join(dir, 'boot.log');
  const sessionHeader = `\r\n=== [Venlix] Starting VM "${vm.name}" at ${now()} ===\r\n\r\n`;
  try {
    fs.appendFileSync(bootLogPath, sessionHeader, 'utf8');
  } catch (e) {}
  const logFile = fs.openSync(path.join(dir, 'qemu.log'), 'a');
  const args = buildQemuArgs(vm);
  const pidFile = path.join(dir, 'qemu.pid');
  // Clear any stale pid from a previous run so the checks below are truthful.
  try { fs.unlinkSync(pidFile); } catch (e) {}

  let child;
  try {
    child = spawn('qemu-system-x86_64', args, { stdio: ['ignore', logFile, logFile] });
  } catch (e) {
    try { fs.closeSync(logFile); } catch (_) {}
    return { ok: false, error: 'qemu spawn failed: ' + e.message + '. Is qemu-system-x86_64 installed?' };
  }
  child.on('error', (e) => {
    try { fs.closeSync(logFile); } catch (_) {}
    console.error('[qemu] spawn error:', e.message);
  });
  child.on('exit', () => {
    try { fs.closeSync(logFile); } catch (e) {}
  });

  // QEMU runs with -daemonize: the launcher parent exits immediately after
  // the real daemon forks. Wait for the pidfile to appear, then verify that
  // daemon is actually alive, and capture stderr if it never showed up.
  const DEADLINE = Date.now() + 5000;
  let daemonPid = null;
  while (Date.now() < DEADLINE) {
    try {
      const txt = fs.readFileSync(pidFile, 'utf8').trim();
      daemonPid = parseInt(txt, 10);
      if (daemonPid > 0) break;
    } catch (e) {}
    if (child.exitCode !== null && child.exitCode !== undefined && child.exitCode !== 0) {
      // Launcher failed hard (bad args, missing binary) — no daemon will ever appear.
      break;
    }
    execSync('sleep 0.15', { stdio: 'ignore' });
  }

  let alive = false;
  if (daemonPid > 0) {
    // Re-check twice: a daemon can fail right after writing its pidfile.
    for (let i = 0; i < 2; i++) {
      try { process.kill(daemonPid, 0); alive = true; } catch (e) { alive = false; }
      if (!alive) break;
      execSync('sleep 0.3', { stdio: 'ignore' });
    }
  }

  if (!alive) {
    let tail = '';
    try {
      tail = fs.readFileSync(path.join(dir, 'qemu.log'), 'utf8').split('\n').slice(-12).join('\n').trim();
    } catch (e) {}
    try { fs.unlinkSync(pidFile); } catch (e) {}
    let hint = '';
    if (/cannot (set up|allocate) guest memory|Cannot allocate memory/i.test(tail)) {
      hint = `\n\nQEMU could not map ${parseInt(vm.memory, 10) || 0} MB of guest RAM: the kernel refused the mmap under its overcommit policy. Enable overcommit on this node:  sudo sysctl -w vm.overcommit_memory=1  (persist in /etc/sysctl.d/99-venlix-vm.conf). Adding swap is also recommended when oversubscribing RAM.`;
    }
    return {
      ok: false,
      error: 'QEMU failed to start. ' + (tail ? 'Last QEMU output:\n' + tail : 'No output captured (is qemu-system-x86_64 installed? On containers without /dev/kvm set NO_KVM=1 in the agent .env).') + hint,
    };
  }

  vm.updated_at = now();
  state.upsertVm(vm);
  return { ok: true, pid: daemonPid };
}

function stopVm(vm, force = false) {
  const pid = pidOf(vm);
  if (!pid) {
    try { fs.unlinkSync(path.join(vmDir(vm), 'qemu.pid')); } catch (e) {}
    return { ok: true, message: 'not running' };
  }
  try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch (e) {}
  if (!force) {
    const end = Date.now() + 5000;
    while (Date.now() < end && isRunning(vm)) {
      try { execSync('sleep 0.2', { stdio: 'ignore' }); } catch (e) {}
    }
  }
  if (isRunning(vm)) {
    try { process.kill(pid, 'SIGKILL'); } catch (e) {}
  }
  // The kernel only drops the hostfwd sockets once the process is really gone.
  // Returning before that hands the ports to nobody and they leak for the life
  // of the node, which is how a deleted VM ended up squatting 25501.
  const ports = [vm.ssh_port, vm.agent_port].filter(Boolean);
  for (const p of ports) waitPortFree(p, 5000);
  // Last resort: the process may have been re-forked under a different pid.
  const survivor = pidFromProc(vm);
  if (survivor) {
    try { process.kill(survivor, 'SIGKILL'); } catch (e) {}
    try { execSync('sleep 0.5', { stdio: 'ignore' }); } catch (e) {}
    for (const p of ports) waitPortFree(p, 3000);
  }
  try { fs.unlinkSync(path.join(vmDir(vm), 'qemu.pid')); } catch (e) {}
  vm.updated_at = now();
  state.upsertVm(vm);
  const stuck = ports.filter((p) => portIsListening(p));
  if (stuck.length) {
    return { ok: false, message: `qemu stopped but port(s) ${stuck.join(', ')} are still held by another process` };
  }
  return { ok: true };
}

function restartVm(vm) {
  const stopped = stopVm(vm);
  if (stopped && stopped.ok === false) {
    return { ok: false, error: stopped.error || stopped.message || 'Could not stop VM for restart' };
  }
  return startVm(vm);
}

function removeVm(vm, force = false) {
  // Always attempt the teardown, never gate it on isRunning(): a VM whose
  // pidfile went missing still has a live qemu holding its ports.
  stopVm(vm, force || true);
  const survivor = pidFromProc(vm);
  if (survivor) {
    try { process.kill(survivor, 'SIGKILL'); } catch (e) {}
    try { execSync('sleep 0.5', { stdio: 'ignore' }); } catch (e) {}
  }
  for (const p of [vm.ssh_port, vm.agent_port].filter(Boolean)) waitPortFree(p, 5000);
  try {
    fs.rmSync(vmDir(vm), { recursive: true, force: true });
  } catch (e) {}
  state.removeVm(vm.id);
  return { ok: true };
}

function updateVm(vm, data) {
  const booleans = ['start_on_boot', 'gui_mode', 'ballooning', 'secure_boot', 'tpm', 'install_guest_agent', 'enable_monitoring', 'enable_backups'];
  const jsons = {
    port_forwards: (v) => (Array.isArray(v) ? JSON.stringify(v) : v),
    additional_disks: (v) => (Array.isArray(v) ? JSON.stringify(v) : v),
    cloudinit_packages: (v) => (Array.isArray(v) ? JSON.stringify(v) : v),
    cloudinit_commands: (v) => (Array.isArray(v) ? JSON.stringify(v) : v),
    cloudinit_files: (v) => (Array.isArray(v) ? JSON.stringify(v) : v),
  };
  const ints = ['memory', 'cpus', 'cpu_sockets', 'cores_per_socket', 'threads_per_core', 'cpu_units', 'cpu_limit', 'mem_min', 'mem_max', 'memory_hotplug', 'nic_count'];
  const fields = ['name', 'hostname', 'username', 'password', 'memory', 'cpus', 'disk_size', 'gui_mode', 'port_forwards', 'start_on_boot', 'startup_command', 'notes',
    'description', 'tag', 'region', 'vmid', 'cpu_sockets', 'cores_per_socket', 'threads_per_core', 'cpu_model', 'cpu_units', 'cpu_limit', 'mem_min', 'mem_max',
    'ballooning', 'memory_hotplug', 'machine_type', 'firmware', 'secure_boot', 'tpm', 'boot_order', 'nic_model', 'nic_count', 'storage_pool', 'disk_format',
    'additional_disks', 'cloudinit_userdata', 'cloudinit_packages', 'cloudinit_commands', 'cloudinit_files', 'startup_script', 'install_guest_agent',
    'neofetch_banner', 'spoof_hw', 'spoof_hypervisor', 'spoof_bios_vendor', 'spoof_bios_version', 'spoof_bios_date',
    'spoof_sys_manufacturer', 'spoof_sys_product', 'spoof_sys_version', 'spoof_sys_serial',
    'spoof_board_manufacturer', 'spoof_board_product', 'spoof_board_serial',
    'enable_monitoring', 'enable_backups', 'backup_schedule', 'timezone', 'locale', 'advanced'];
  for (const f of fields) {
    if (data[f] !== undefined) {
      if (jsons[f]) vm[f] = jsons[f](data[f]);
      else if (booleans.includes(f)) vm[f] = data[f] ? 1 : 0;
      else if (ints.includes(f)) vm[f] = parseInt(data[f], 10) || vm[f];
      else vm[f] = data[f];
    }
  }
  vm.updated_at = now();
  state.upsertVm(vm);
  const needSeed = ['hostname', 'username', 'password', 'timezone', 'locale', 'cloudinit_packages', 'cloudinit_commands', 'cloudinit_files', 'cloudinit_userdata', 'startup_script', 'neofetch_banner'].some((f) => data[f] !== undefined);
  if (needSeed) writeSeed(vm);
  return vm;
}

function resizeDisk(vm, newSize) {
  if (isRunning(vm)) throw new Error('Cannot resize disk while VM is running. Stop the VM first.');
  if (!/^[0-9]+[GM]$/i.test(newSize)) throw new Error('Disk size must be like 50G or 512M');
  const r = spawnSync('qemu-img', ['resize', vm.img_file, newSize], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || 'Failed to resize disk');
  vm.disk_size = newSize.toUpperCase();
  vm.updated_at = now();
  state.upsertVm(vm);
  return vm;
}

function freeDiskBytes() {
  try {
    const out = execSync(`df -B1 "${VM_DIR}"`, { encoding: 'utf8' }).trim().split('\n')[1].split(/\s+/);
    return parseInt(out[3], 10) || 0;
  } catch (e) { return 0; }
}

function normalizeDiskSize(size) {
  const m = String(size || '').trim().toUpperCase().match(/^([0-9]+)([GM])$/);
  if (!m) throw new Error('Disk size must be like 50G or 512M');
  const num = parseInt(m[1], 10);
  if (num < 1) throw new Error('Disk size must be at least 1 unit');
  return { number: num, unit: m[2] };
}

// Attach a new data disk (qcow2) to the VM. VM must be stopped so QEMU picks it
// up on next boot; the panel warns if it is running.
function addDataDisk(vm, data) {
  if (isRunning(vm)) throw new Error('Stop the VM before adding a data disk so it can attach on next boot.');
  const { number, unit } = normalizeDiskSize(data && data.size);
  const size = number + unit;
  const bus = String((data && data.bus) || 'virtio').replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'virtio';
  const wantBytes = size.endsWith('G') ? number * 1024 ** 3 : number * 1024 ** 2;
  const freeNow = freeDiskBytes();
  if (freeNow < wantBytes + 2 * 1024 ** 3) {
    throw new Error(`Not enough disk space: needs ${size} (+2 GB headroom) but only ${(freeNow / 1024 ** 3).toFixed(1)} GB free on the node.`);
  }
  const dir = vmDir(vm);
  let disks = [];
  try { disks = JSON.parse(vm.additional_disks || '[]'); } catch (e) { disks = []; }
  let name = String((data && data.name) || '').replace(/[^a-zA-Z0-9_\-.]/g, '').slice(0, 40);
  if (!name) name = 'data-' + (disks.length + 1);
  let file = path.join(dir, name.endsWith('.qcow2') ? name : name + '.qcow2');
  let i = 1;
  while (fs.existsSync(file)) {
    i++;
    file = path.join(dir, `${name}-${i}.qcow2`);
  }
  const r = spawnSync('qemu-img', ['create', '-f', 'qcow2', file, size], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Failed to create data disk: ' + (r.stderr || 'qemu-img returned ' + r.status));
  disks.push({ name: path.basename(file, '.qcow2'), size, bus, file });
  vm.additional_disks = JSON.stringify(disks);
  vm.updated_at = now();
  state.upsertVm(vm);
  return vm;
}

// Grow an existing data disk (by name). Works while stopped; while running the
// guest needs to re-read its partition (e.g. growpart) to use it.
function growDataDisk(vm, diskName, newSize) {
  const { unit } = normalizeDiskSize(newSize);
  let disks = [];
  try { disks = JSON.parse(vm.additional_disks || '[]'); } catch (e) { disks = []; }
  const idx = disks.findIndex((d) => d.name === diskName || path.basename(String(d.file || '')).replace(/\.qcow2$/, '') === diskName);
  if (idx < 0) throw new Error('Data disk not found: ' + diskName);
  const disk = disks[idx];
  const cur = normalizeDiskSize(disk.size);
  const next = normalizeDiskSize(newSize);
  const curBytes = cur.unit === 'G' ? cur.number * 1024 ** 3 : cur.number * 1024 ** 2;
  const nextBytes = next.unit === 'G' ? next.number * 1024 ** 3 : next.number * 1024 ** 2;
  if (nextBytes < curBytes) throw new Error('New size must be larger than the current size (' + disk.size + '). Shrinking is not supported.');
  const file = disk.file || path.join(vmDir(vm), disk.name.endsWith('.qcow2') ? disk.name : disk.name + '.qcow2');
  const r = spawnSync('qemu-img', ['resize', file, next.number + next.unit], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Failed to grow data disk: ' + (r.stderr || 'qemu-img returned ' + r.status));
  disk.size = next.number + next.unit;
  disks[idx] = disk;
  vm.additional_disks = JSON.stringify(disks);
  vm.updated_at = now();
  state.upsertVm(vm);
  return vm;
}

// Older QEMU sessions opened boot.log without O_APPEND. Clearing it while they
// ran left NUL holes; strip them before sending the log to the panel/browser.
function cleanBootText(value) {
  return String(value == null ? '' : value).replace(/\0/g, '');
}

function bootLog(vm) {
  const dir = vmDir(vm);
  let content = '';
  const bootLogP = path.join(dir, 'boot.log');
  const qemuLog = path.join(dir, 'qemu.log');
  if (fs.existsSync(bootLogP)) {
    try {
      const data = cleanBootText(fs.readFileSync(bootLogP, 'utf8'));
      if (data && data.trim()) content += data;
    } catch (e) {}
  }
  if (fs.existsSync(qemuLog)) {
    try {
      const qdata = cleanBootText(fs.readFileSync(qemuLog, 'utf8'));
      if (qdata && qdata.trim()) {
        content = (content ? content + '\n\n=== QEMU System Output ===\n' : '') + qdata;
      }
    } catch (e) {}
  }
  return content || '[Boot Log] No boot output recorded yet.';
}

function clearBootLog(vm) {
  for (const f of ['boot.log', 'qemu.log']) {
    try { fs.writeFileSync(path.join(vmDir(vm), f), '', 'utf8'); } catch (e) {}
  }
  return { ok: true };
}

function uptimeSeconds(vm) {
  const pid = pidOf(vm);
  if (!pid) return 0;
  try {
    const out = execSync(`ps -o etimes= -p ${pid}`, { encoding: 'utf8' }).trim();
    return parseInt(out, 10) || 0;
  } catch (e) { return 0; }
}

function memUsageBytes(vm) {
  const pid = pidOf(vm);
  if (!pid) return 0;
  try {
    const out = execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim();
    return (parseInt(out, 10) || 0) * 1024;
  } catch (e) { return 0; }
}

function cpuUsagePct(vm) {
  const pid = pidOf(vm);
  if (!pid) return 0;
  try {
    const out = execSync(`ps -o %cpu= -p ${pid}`, { encoding: 'utf8' }).trim();
    return Math.round((parseFloat(out) || 0) * 10) / 10;
  } catch (e) { return 0; }
}

function diskActualBytes(vm) {
  try {
    if (vm.img_file && fs.existsSync(vm.img_file)) {
      return fs.statSync(vm.img_file).size;
    }
  } catch (e) {}
  return 0;
}

function liveStats(vm) {
  const running = isRunning(vm);
  const pid = running ? pidOf(vm) : null;
  const uptime = running ? uptimeSeconds(vm) : 0;
  const memUsedBytes = running ? memUsageBytes(vm) : 0;
  const cpuPct = running ? cpuUsagePct(vm) : 0;
  const totalMemBytes = (parseInt(vm.memory, 10) || 1024) * 1024 * 1024;
  const memPct = totalMemBytes > 0 ? Math.min(100, Math.round((memUsedBytes / totalMemBytes) * 100)) : 0;
  const diskBytes = diskActualBytes(vm);
  let totalDiskBytes = 20 * 1024 * 1024 * 1024;
  if (vm.disk_size) {
    const m = String(vm.disk_size).trim().match(/^(\d+)([GMK]?)$/i);
    if (m) {
      const num = parseInt(m[1], 10);
      const unit = (m[2] || 'G').toUpperCase();
      if (unit === 'G') totalDiskBytes = num * 1024 * 1024 * 1024;
      else if (unit === 'M') totalDiskBytes = num * 1024 * 1024;
      else if (unit === 'K') totalDiskBytes = num * 1024;
    }
  }
  const diskPct = totalDiskBytes > 0 ? Math.min(100, Math.round((diskBytes / totalDiskBytes) * 100)) : 0;
  return {
    id: vm.id,
    uuid: vm.uuid,
    name: vm.name,
    status: running ? 'running' : 'stopped',
    running,
    pid,
    uptime,
    cpu: { percent: cpuPct, cpus: vm.cpus || 1 },
    memory: { used_bytes: memUsedBytes, used_mb: Math.round(memUsedBytes / 1024 / 1024), total_mb: vm.memory, percent: memPct },
    disk: { allocated: vm.disk_size, actual_bytes: diskBytes, actual_mb: Math.round(diskBytes / 1024 / 1024), percent: diskPct },
    ports: { ssh: vm.ssh_port, vnc: vm.vnc_port, agent: vm.agent_port },
    updated_at: now(),
  };
}

function startOnBootAll() {
  for (const vm of state.allVms()) {
    if (!vm.start_on_boot) continue;
    // LXC records live in the same state file. Sending one through the QEMU
    // engine created disk.qcow2, wrote a seed and grabbed the container's SSH
    // port before lxc.startOnBootAll() tried to start it.
    if (String(vm.virt_type || '').toLowerCase() === 'lxc') continue;
    let result;
    try {
      result = startVm(vm);
    } catch (e) {
      process.stderr.write(`[qemu] autostart vm ${vm.id} threw: ${(e && e.message) || e}\n`);
      continue;
    }
    if (result && result.ok === false) {
      process.stderr.write(`[qemu] autostart vm ${vm.id} failed: ${result.error || result.message || JSON.stringify(result)}\n`);
    }
  }
}

function usage() {
  return {
    qemu: hasBin('qemu-system-x86_64'),
    cloudLocalds: hasBin('cloud-localds'),
    wget: hasBin('wget'),
    kvm: hasKvm(),
  };
}

function hostStats() {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memPct = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

  // Also read the real host hardware (visible via /proc/meminfo inside a
  // container) vs the container's cgroup cap. In a container hostMem is the
  // physical RAM; totalMem here is the capped view. We report BOTH so the
  // panel isn't confusing about why a 180GB box only lets VMs use 16GB.
  let hostTotalMb = totalMem / 1024 / 1024;
  let hostFreeMb = freeMem / 1024 / 1024;
  let cgroupLimitMb = null;
  try {
    const mi = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = mi.match(/MemTotal:\s+(\d+)\s+kB/);
    const f = mi.match(/MemAvailable:\s+(\d+)\s+kB/) || mi.match(/MemFree:\s+(\d+)\s+kB/);
    if (m) hostTotalMb = parseInt(m[1], 10) / 1024 / 1024;
    if (f) hostFreeMb = parseInt(f[1], 10) / 1024 / 1024;
  } catch (e) {}
  try {
    const max = parseInt(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), 10);
    if (Number.isFinite(max) && max > 0 && max < os.totalmem()) cgroupLimitMb = max / 1024 / 1024;
  } catch (e) {}
  try {
    const lim = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim(), 10);
    if (Number.isFinite(lim) && lim > 0 && lim < os.totalmem()) cgroupLimitMb = Math.min(cgroupLimitMb || Infinity, lim / 1024 / 1024);
  } catch (e) {}

  const load = os.loadavg();
  let disk = { total_bytes: 0, used_bytes: 0, free_bytes: 0, total_gb: '0', used_gb: '0', free_gb: '0', percent: 0 };
  try {
    const dfOut = execSync('df -B1 /', { encoding: 'utf8' }).trim().split('\n')[1].split(/\s+/);
    const total = parseInt(dfOut[1], 10) || 0;
    const used = parseInt(dfOut[2], 10) || 0;
    const free = parseInt(dfOut[3], 10) || 0;
    disk = {
      total_bytes: total, used_bytes: used, free_bytes: free,
      total_gb: (total / (1024 ** 3)).toFixed(1),
      used_gb: (used / (1024 ** 3)).toFixed(1),
      free_gb: (free / (1024 ** 3)).toFixed(1),
      percent: total > 0 ? Math.round((used / total) * 100) : 0,
    };
  } catch (e) {}
  let qemuVer = 'not installed';
  try {
    qemuVer = execSync('qemu-system-x86_64 --version', { encoding: 'utf8' }).trim().split('\n')[0];
  } catch (e) {}
  let swap = { total_mb: 0, used_mb: 0, free_mb: 0, percent: 0 };
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalMatch = meminfo.match(/SwapTotal:\s+(\d+)\s+kB/);
    const freeMatch = meminfo.match(/SwapFree:\s+(\d+)\s+kB/);
    if (totalMatch && freeMatch) {
      const t = parseInt(totalMatch[1], 10), f = parseInt(freeMatch[1], 10), u = t - f;
      swap = { total_mb: Math.round(t / 1024), used_mb: Math.round(u / 1024), free_mb: Math.round(f / 1024), percent: t > 0 ? Math.round((u / t) * 100) : 0 };
    }
  } catch (e) {}

  const vms = state.allVms();
  const running = vms.filter(isRunning);
  let allocatedMem = 0, allocatedCpus = 0;
  const vmUsages = [];
  for (const v of vms) {
    allocatedMem += parseInt(v.memory, 10) || 0;
    allocatedCpus += parseInt(v.cpus, 10) || 1;
    if (isRunning(v)) {
      vmUsages.push({ id: v.id, uuid: v.uuid, name: v.name, cpu_percent: cpuUsagePct(v), memory_mb: Math.round(memUsageBytes(v) / 1024 / 1024), memory_alloc: v.memory, disk_size: v.disk_size });
    }
  }

  const s = state.get();
  const singleCpu = cpus.length ? cpus.reduce((a, c) => a + c.times.idle, 0) === 0 : true;
  let overallPct = 0;
  try {
    const totalTime = cpus.reduce((a, c) => a + Object.values(c.times).reduce((x, y) => x + y, 0), 0);
    const idleTime = cpus.reduce((a, c) => a + c.times.idle, 0);
    if (totalTime > 0) overallPct = 100 - Math.round((100 * idleTime) / totalTime);
  } catch (e) {}
  overallPct = Math.max(0, Math.min(100, overallPct));

  return {
    id: s.nodeId,
    name: s.name,
    hostname: os.hostname(),
    status: 'online',
    location: s.location,
    ip: '', // best-effort below
    uptime_seconds: Math.floor(os.uptime()),
    process_uptime: Math.floor(process.uptime()),
    os: { type: os.type(), release: os.release(), arch: os.arch(), platform: os.platform() },
    cpu: { model: cpus[0] ? cpus[0].model : 'x86_64 Processor', cores_count: cpus.length, percent: overallPct, per_core: cpus.map(() => overallPct), load_avg: [load[0].toFixed(2), load[1].toFixed(2), load[2].toFixed(2)] },
    memory: { total_mb: Math.round(totalMem / 1024 / 1024), used_mb: Math.round(usedMem / 1024 / 1024), free_mb: Math.round(freeMem / 1024 / 1024), percent: memPct, host_total_mb: Math.round(hostTotalMb), host_free_mb: Math.round(hostFreeMb), cgroup_limit_mb: cgroupLimitMb ? Math.round(cgroupLimitMb) : null, container_capped: !!cgroupLimitMb },
    swap,
    disk,
    hypervisor: { qemu_installed: usage().qemu, qemu_version: qemuVer, kvm_support: hasKvm(), cloud_init: spinupOk() },
    vms: { total: vms.length, running: running.length, stopped: vms.length - running.length, allocated_memory_mb: allocatedMem, allocated_cpus: allocatedCpus, active_top_vms: vmUsages },
    updated_at: now(),
  };
}

function spinupOk() {
  return hasBin('cloud-localds') && hasBin('qemu-img') && hasBin('wget');
}

function getPublicIp() {
  try {
    const out = execSync('curl -s -m 3 ifconfig.me', { encoding: 'utf8' }).trim();
    if (out) return out;
  } catch (e) {}
  try {
    const out = execSync(`hostname -I`, { encoding: 'utf8' }).trim().split(' ')[0];
    if (out) return out;
  } catch (e) {}
  return '';
}

const AGENT_ROOT = path.resolve(__dirname, '..');
const UPDATE_TMP = path.join(os.tmpdir(), 'venlix-node-update');

// Pull the latest node-agent code from the panel repo, reinstall deps, then
// restart the systemd service (`venlix-node`) in the background so this HTTP
// request can return a result before the process is recycled.
function updateAgent({ repo, branch, log }) {
  log = log || (() => {});
  if (!process.getuid || process.getuid() !== 0) {
    log('update requires root (agent runs as root systemd service)');
    throw new Error('Agent must be root to self-update');
  }
  // 1. Shallow-clone only the file tree we need (cheap GET of the repo head).
  fs.rmSync(UPDATE_TMP, { recursive: true, force: true });
  const clone = spawnSync('git', ['clone', '--depth', '1', '--branch', branch, '--single-branch', repo, UPDATE_TMP], { encoding: 'utf8' });
  if (clone.status !== 0) {
    const msg = (clone.stderr || '').split('\n').filter(Boolean).pop() || 'git clone failed';
    log('clone failed: ' + msg);
    throw new Error('git clone failed: ' + msg);
  }
  const srcAgent = path.join(UPDATE_TMP, 'node-agent');
  if (!fs.existsSync(srcAgent)) {
    log('node-agent/ folder not found in repo head');
    fs.rmSync(UPDATE_TMP, { recursive: true, force: true });
    throw new Error('node-agent folder not found in repo head');
  }
  // 2. Copy fresh files over the installed agent (preserve .env and data).
  const entries = fs.readdirSync(srcAgent);
  for (const ent of entries) {
    if (ent === '.env' || ent === 'data') continue;
    fs.rmSync(path.join(AGENT_ROOT, ent), { recursive: true, force: true });
    fs.cpSync(path.join(srcAgent, ent), path.join(AGENT_ROOT, ent), { recursive: true });
  }
  // 3. Reinstall dependencies.
  const npm = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: AGENT_ROOT, encoding: 'utf8' });
  if (npm.status !== 0) {
    log('npm install failed: ' + (npm.stderr || '').split('\n').filter(Boolean).pop());
    throw new Error('npm install failed after update');
  }
  // 4. Restart the service in background.
  const child = spawn('systemctl', ['restart', 'venlix-node'], { detached: true, stdio: 'ignore' });
  // No 'error' listener = uncaughtException when systemctl is absent (containers).
  child.on('error', (e) => log('service restart failed: ' + e.message));
  child.unref();
  log('update complete; restarting venlix-node service');
  return { ok: true, message: 'Agent updated and restarting' };
}

// ---------------------------------------------------------------------------
// In-guest execution via the vpanel guest agent (POST /exec on the VM's agent
// port, forwarded from host to guest:9090). Requires the VM to be running and
// the guest agent token.
// ---------------------------------------------------------------------------
function execInGuest(vm, cmd, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (!vm.agent_port) return reject(new Error('VM has no agent port assigned'));
    if (!vm.agent_token) return reject(new Error('VM has no guest agent token'));
    const body = JSON.stringify({ cmd: String(cmd), timeout: Math.max(5, Math.floor(timeoutMs / 1000)) });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: vm.agent_port,
        path: '/exec',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Authorization': 'Bearer ' + vm.agent_token,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch (e) { parsed = null; }
          if (res.statusCode >= 400) {
            return reject(new Error((parsed && parsed.error) || ('Guest agent error ' + res.statusCode)));
          }
          resolve(parsed || {});
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Guest agent timed out')));
    req.on('error', (e) => reject(e));
    req.end(body);
  });
}

// ---------------------------------------------------------------------------
// tmate: run the tmate installer + a fresh session in the guest, read back the
// generated "ssh <random>@tmate.io" server address. Requires internet inside
// the guest (tmate connects out). Stores the address on the vm so the panel can
// read it later.
// ---------------------------------------------------------------------------
async function getTmateSsh(vm) {
  if (!isRunning(vm)) throw new Error('VM must be running to reach the tmate session');
  const script = [
    'export DEBIAN_FRONTEND=noninteractive',
    'command -v tmux >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq tmux) >/dev/null 2>&1 || true',
    'command -v tmate >/dev/null 2>&1 || (apt-get install -y -qq tmate) >/dev/null 2>&1 || true',
    'rm -f /tmp/tmate.sock 2>/dev/null || true',
    'tmux kill-session -t vpanel-tmate 2>/dev/null || true',
    'tmate -S /tmp/tmate.sock new-session -d -s vpanel-tmate 2>/dev/null || true',
    'for i in $(seq 1 45); do [ -S /tmp/tmate.sock ] && break; sleep 1; done',
    'tmate -S /tmp/tmate.sock wait tmate-ready 2>/dev/null || true',
    "tmate -S /tmp/tmate.sock display -p '#{tmate_ssh}' 2>/dev/null || true",
    'rm -f /tmp/tmate_addr 2>/dev/null || true',
    "tmate -S /tmp/tmate.sock display -p '#{tmate_ssh}' >/tmp/tmate_addr 2>/dev/null || true",
    'cat /tmp/tmate_addr 2>/dev/null || true',
  ].join('\n');
  // The guest agent / SSH may not be up yet right after boot: retry up to ~3 min.
  const deadline = Date.now() + 3 * 60 * 1000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await execInGuest(vm, script, 180000);
      const out = String((r && r.stdout) || '').trim();
      const m = out.match(/\b([a-z0-9]+)\@tmate\.io\b/i);
      if (!m) throw new Error('tmate did not return an SSH address yet' + (out ? ' (guest output: ' + out.slice(-120) + ')' : ''));
      if (!vm.tmate_ssh || vm.tmate_ssh !== m[1] + '@tmate.io') {
        vm.tmate_ssh = m[1] + '@tmate.io';
        state.upsertVm(vm);
      }
      return vm.tmate_ssh;
    } catch (e) {
      lastErr = e;
      // "no agent port/token" style errors will not fix themselves with retries
      if (/no agent port|no guest agent token/i.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  throw new Error('Guest did not become reachable in 3 minutes (still booting / no internet / guest agent missing). Last error: ' + (lastErr ? lastErr.message : 'timeout'));
}

async function regenerateTmate(vm) {
  // stopVm/startVm are synchronous and return an object — the old `await
  // stopVm(...).catch(...)` threw a TypeError and made every tmate regen fail.
  stopVm(vm, true);
  const started = startVm(vm);
  if (started && started.ok === false) throw new Error(started.error || 'VM failed to start for tmate regeneration');
  await new Promise((r) => setTimeout(r, 30000));
  return getTmateSsh(vm);
}

// ---------------------------------------------------------------------------
// Reinstall a VM from an OS template. Optionally switch to a different template
// (os is the template name, e.g. "Ubuntu 22.04"). Wipes the current disk and
// reprovisions from the template image, reapplying cloud-init.
// ---------------------------------------------------------------------------
async function reinstallVm(vm, { os } = {}) {
  const osList = state.osList();
  let entry = null;
  if (os) {
    entry = osList.find((o) => o[0] === os);
    if (!entry) throw new Error('Unknown OS template: ' + os);
  } else {
    entry = osList.find((o) => o[0] === vm.os_name) || osList[0] || [];
  }
  stopVm(vm, true);

  if (vm.img_file && fs.existsSync(vm.img_file)) {
    try { fs.unlinkSync(vm.img_file); } catch (e) {}
  }
  if (vm.seed_file && fs.existsSync(vm.seed_file)) {
    try { fs.unlinkSync(vm.seed_file); } catch (e) {}
  }

  vm.os_name = String(entry[0] || vm.os_name);
  vm.os_type = String(entry[1] || '');
  vm.codename = String(entry[2] || '');
  vm.img_url = String(entry[3] || vm.img_url);
  vm.username = String(vm.username || entry[4] || 'root').toLowerCase();
  vm.tmate_ssh = '';
  vm.updated_at = now();
  state.upsertVm(vm);

  prepareImage(vm);
  const started = startVm(vm);
  // Report a failed boot instead of answering ok:true — the panel would show
  // "reinstalled" for a VM that never came up.
  if (started && started.ok === false) throw new Error(started.error || 'VM failed to start after reinstall');
  return { ok: true, vm };
}


module.exports = {
  ensureDirs, VM_DIR, createVm, prepareImage, startVm, stopVm, restartVm, removeVm, updateVm,
  resizeDisk, bootLog, clearBootLog, liveStats, getVm: state.getVm,
  hostStats, startOnBootAll, usage, hasKvm, updateAgent,
  isRunning, statusOf, allVms: state.allVms, getHostStatsOnce: getPublicIp,
  reinstallVm, getTmateSsh, regenerateTmate,
};
