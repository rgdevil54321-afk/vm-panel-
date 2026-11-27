'use strict';
// ============================================================================
// Pure LXC configuration builder.
//
// Both the panel (src/services/lxcService.js) and the node agent
// (node-agent/lib/lxc.js) render the same container config. Keeping the builder
// dependency-free means it can be unit-tested without a database or an installed
// lxc, and it keeps the two engines from drifting apart again.
// ============================================================================

function intOr(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function buildLxcConfig({
  name,
  rootfsPath,
  memory,
  cpus,
  hostMemMb = 0,
  managedBy = 'Venlix',
}) {
  const memMb = Math.max(64, intOr(memory, 512));
  const cpuCount = Math.max(1, intOr(cpus, 1));
  const hostMb = Math.max(0, intOr(hostMemMb, 0));
  // memory.max gets headroom over the advertised soft limit, but can never be
  // larger than the host's real RAM.
  const memHardMb = Math.max(memMb, Math.min(Math.round(memMb * 1.5), hostMb || (memMb * 2)));

  const lines = [
    '# Managed by ' + managedBy + ' - edits are overwritten on next start.',
    'lxc.uts.name = ' + name,
    'lxc.arch = linux64',
    // Container root lives inside the VM directory so delete/backup/restore
    // reuse the same per-VM folder the QEMU path uses.
    'lxc.rootfs.path = dir:' + rootfsPath,
    // --- host networking -----------------------------------------------------
    // The container shares the host netns, so sshd binds the allocated host port
    // directly and the panel keeps dialling 127.0.0.1:<port>.
    'lxc.net.0.type = none',
    // --- devices -------------------------------------------------------------
    // These rules only take effect with the cgroup2 eBPF device controller; on a
    // cgroup v1 host LXC ignores them.
    'lxc.cgroup2.devices.allow = c 1:3 rwm',    // /dev/null
    'lxc.cgroup2.devices.allow = c 1:5 rwm',    // /dev/zero
    'lxc.cgroup2.devices.allow = c 1:7 rwm',    // /dev/full
    'lxc.cgroup2.devices.allow = c 1:8 rwm',    // /dev/random
    'lxc.cgroup2.devices.allow = c 1:9 rwm',    // /dev/urandom
    'lxc.cgroup2.devices.allow = c 5:0 rwm',    // /dev/tty
    'lxc.cgroup2.devices.allow = c 5:1 rwm',    // /dev/console
    'lxc.cgroup2.devices.allow = c 5:2 rwm',    // /dev/ptmx
    'lxc.cgroup2.devices.allow = c 136:* rwm',  // /dev/pts/*
    'lxc.cgroup2.devices.allow = c 10:200 rwm', // /dev/net/tun
    // optional: a node without the tun module must still be able to start a
    // container. Without it a missing /dev/net/tun makes lxc-start abort with
    // "Failed to setup mount entries".
    'lxc.mount.entry = /dev/net/tun dev/net/tun none bind,create=file,optional',
    // --- resource limits -----------------------------------------------------
    // memory.high is the advertised plan size (soft throttle); memory.max is
    // headroom above it so page-cache growth does not OOM the container's init.
    'lxc.cgroup2.memory.high = ' + memMb + 'M',
    'lxc.cgroup2.memory.max = ' + memHardMb + 'M',
    'lxc.cgroup2.cpu.max = ' + (cpuCount * 100000) + ' 100000',
    // --- compatibility -------------------------------------------------------
    // AppArmor's generated profile denies the host network namespace and the
    // /dev bind mounts used above.
    'lxc.apparmor.profile = unconfined',

    // Populate /dev (systemd guests require it). The key is the boolean
    // lxc.autodev. lxc.hook.autodev is a *path to a hook script*: writing
    // "lxc.hook.autodev = 1" makes lxc-start try to execute a program called
    // "1" and aborts every start with "Failed to run autodev hooks".
    'lxc.autodev = 1',

    // No virtual consoles (the panel never attaches to ttyN), but keep a real
    // devpts instance: sshd and lxc-attach both need /dev/pts and /dev/ptmx.
    // Setting pty.max to 0 leaves the container without ptys and breaks SSH.
    'lxc.tty.max = 0',
    'lxc.pty.max = 1024',
    'lxc.console.path = none',

    // Mount the standard kernel filesystems. Without this a minimal rootfs
    // (Alpine) starts with no /proc or /sys.
    'lxc.mount.auto = proc:mixed sys:mixed cgroup:mixed',

    // Drop the dangerous capabilities a rented container must never hold. The
    // old "lxc.cap.drop =" (empty) cleared LXC's defaults and left the guest
    // with every capability, including CAP_SYS_MODULE on the host kernel.
    'lxc.cap.drop = sys_module mac_admin mac_override sys_time',
  ];

  return lines.join('\n') + '\n';
}

module.exports = { buildLxcConfig };
