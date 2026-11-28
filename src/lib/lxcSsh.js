'use strict';
// ============================================================================
// Pure LXC SSH bootstrap builder.
//
// Both the panel (src/services/lxcService.js) and the node agent
// (node-agent/lib/lxc.js) run this script inside a container after it reaches
// RUNNING. Keeping it dependency-free makes it unit-testable without LXC and
// stops the two engines from drifting back to the old "sed sshd_config, then
// hope systemd starts it" approach — which left the terminal with
// "sshd not reachable" on minimal templates where systemd/sshd were absent.
// ============================================================================

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'";
}

function safeName(value) {
  return String(value == null ? '' : value).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
}

function portNumber(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : 22;
}

function buildLxcSshBootstrap({ sshPort, password = '', username = '', agentScript = '', managedBy = 'Venlix' } = {}) {
  const port = portNumber(sshPort);
  const user = safeName(username);
  const pass = String(password || '');
  const lines = [
    '# Managed by ' + managedBy + ' - regenerated on every SSH repair.',
    'set -u',
    '',
    'echo "[vpanel-ssh] Ensuring sshd is listening on 127.0.0.1:' + port + '" >&2',
    '',
    '# 1) Locate sshd. Minimal LXC templates frequently have no openssh-server at',
    '#    all, so install it when it is missing instead of relying on systemd.',
    'SSHD=""',
    'for _candidate in /usr/sbin/sshd /usr/bin/sshd "$(command -v sshd 2>/dev/null || true)"; do',
    '  if [ -n "$_candidate" ] && [ -x "$_candidate" ]; then SSHD="$_candidate"; break; fi',
    'done',
    'if [ -z "$SSHD" ]; then',
    "  echo '[vpanel-ssh] openssh-server is missing; installing it now' >&2",
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    export DEBIAN_FRONTEND=noninteractive',
    '    apt-get update -qq >/dev/null 2>&1 || true',
    '    apt-get install -y -qq openssh-server >/dev/null 2>&1 || true',
    '  elif command -v apk >/dev/null 2>&1; then',
    '    apk add --no-cache openssh >/dev/null 2>&1 || true',
    '  elif command -v dnf >/dev/null 2>&1; then',
    '    dnf install -y openssh-server >/dev/null 2>&1 || true',
    '  elif command -v yum >/dev/null 2>&1; then',
    '    yum install -y openssh-server >/dev/null 2>&1 || true',
    '  fi',
    '  for _candidate in /usr/sbin/sshd /usr/bin/sshd "$(command -v sshd 2>/dev/null || true)"; do',
    '    if [ -n "$_candidate" ] && [ -x "$_candidate" ]; then SSHD="$_candidate"; break; fi',
    '  done',
    'fi',
    'if [ -z "$SSHD" ]; then',
    "  echo '[vpanel-ssh] ERROR: could not find or install sshd' >&2",
    '  exit 1',
    'fi',
    '',
    '# 2) Host keys and the privilege-separation directory. sshd refuses to start',
    '#    without both, and systemd is often not running inside an LXC guest.',
    'mkdir -p /etc/ssh /run/sshd /var/log /etc/ssh/ssh_config.d /etc/ssh/sshd_config.d',
    'chmod 0755 /run/sshd',
    ': >> /var/log/vpanel-sshd.log 2>/dev/null || true',
    // Some images ship an Include pointing at a missing client.conf. OpenSSH
    // prints "Can't load config file ... client.conf: No such file or directory"
    // on every invocation, which pollutes the boot log and confuses diagnosis.
    'for _cfg in /etc/ssh/ssh_config /etc/ssh/sshd_config; do',
    '  if [ -f "$_cfg" ]; then sed -i \'/client\\.conf/d\' "$_cfg" 2>/dev/null || true; fi',
    'done',
    // A glob Include still tries to load a dangling client.conf symlink in the
    // .d directory, so remove any broken symlink there as well.
    'for _dir in /etc/ssh/ssh_config.d /etc/ssh/sshd_config.d; do',
    '  for _f in "$_dir"/*.conf; do',
    '    if [ -L "$_f" ] && [ ! -e "$_f" ]; then rm -f "$_f" 2>/dev/null || true; fi',
    '  done',
    'done',
    'if command -v ssh-keygen >/dev/null 2>&1; then',
    '  ssh-keygen -A >/dev/null 2>&1 || true',
    "  if [ ! -f /etc/ssh/ssh_host_rsa_key ]; then ssh-keygen -q -t rsa -b 2048 -f /etc/ssh/ssh_host_rsa_key -N '' >/dev/null 2>&1 || true; fi",
    'fi',
    'if [ ! -f /etc/ssh/ssh_host_rsa_key ]; then',
    "  echo '[vpanel-ssh] ERROR: no host key available for sshd' >&2",
    '  exit 1',
    'fi',
    '',
    '# 3) A dedicated config. Do not fight Include ordering or duplicate directives',
    '#    in the distro sshd_config: sshd uses the FIRST value it sees, so a stale',
    '#    "Port 22" earlier in the file would silently win over a drop-in.',
    "cat > /etc/ssh/sshd_vpanel_config <<'VPANEL_SSHD_EOF'",
    '# Managed by Venlix; edits are overwritten on the next SSH repair.',
    'Port ' + port,
    'ListenAddress 0.0.0.0',
    'HostKey /etc/ssh/ssh_host_rsa_key',
    'PidFile /run/vpanel-sshd.pid',
    'PermitRootLogin yes',
    'PasswordAuthentication yes',
    'KbdInteractiveAuthentication no',
    'ChallengeResponseAuthentication no',
    'UsePAM no',
    'PermitEmptyPasswords no',
    'LoginGraceTime 60',
    'MaxAuthTries 6',
    'PrintMotd no',
    'TCPKeepAlive yes',
    'VPANEL_SSHD_EOF',
    '',
    '# 4) Credentials. The rootfs pre-seed may not have survived a reinstall.',
    'ROOTSH=/bin/bash',
    '[ -x /bin/bash ] || ROOTSH=/bin/sh',
    'if command -v usermod >/dev/null 2>&1; then usermod -s "$ROOTSH" root 2>/dev/null || true; fi',
  ];

  if (pass) {
    lines.push("printf '%s\\n' " + shq('root:' + pass) + ' | chpasswd 2>/dev/null || true');
  }
  if (user && user !== 'root') {
    lines.push('if ! id ' + shq(user) + ' >/dev/null 2>&1; then');
    lines.push('  if command -v useradd >/dev/null 2>&1; then');
    lines.push('    useradd -m -s "$ROOTSH" ' + shq(user) + ' 2>/dev/null || true');
    lines.push('  elif command -v adduser >/dev/null 2>&1; then');
    lines.push('    adduser -D -s "$ROOTSH" ' + shq(user) + ' 2>/dev/null || true');
    lines.push('  fi');
    lines.push('fi');
    if (pass) {
      lines.push("printf '%s\\n' " + shq(user + ':' + pass) + ' | chpasswd 2>/dev/null || true');
    }
  }

  lines.push(
    '',
    '# 5) Start sshd directly. No systemctl: a container without a running systemd',
    '#    is the exact case that used to leave the panel terminal unreachable.',
    'if [ -f /run/vpanel-sshd.pid ]; then',
    '  _old=$(cat /run/vpanel-sshd.pid 2>/dev/null || true)',
    '  case "$_old" in',
    "    ''|*[!0-9]*) ;;",
    '    *) kill "$_old" 2>/dev/null || true ;;',
    '  esac',
    'fi',
    'if ! "$SSHD" -t -f /etc/ssh/sshd_vpanel_config 2>>/var/log/vpanel-sshd.log; then',
    "  echo '[vpanel-ssh] ERROR: generated sshd config failed validation' >&2",
    '  tail -n 20 /var/log/vpanel-sshd.log >&2 2>/dev/null || true',
    '  exit 1',
    'fi',
    '"$SSHD" -f /etc/ssh/sshd_vpanel_config -E /var/log/vpanel-sshd.log',
    ''
  );

  if (String(agentScript || '').trim()) {
    lines.push('# 6) Guest agent (file manager / exec API).', String(agentScript).replace(/\n+$/, ''), '');
  }

  lines.push(
    '# Final verification: the panel dials the same loopback port.',
    'for _i in 1 2 3 4 5 6 7 8 9 10; do',
    '  if [ -f /run/vpanel-sshd.pid ]; then',
    '    _pid=$(cat /run/vpanel-sshd.pid 2>/dev/null || true)',
    '    case "$_pid" in',
    "      ''|*[!0-9]*) ;;",
    '      *) if kill -0 "$_pid" 2>/dev/null; then echo "[vpanel-ssh] sshd ready on ' + port + '"; exit 0; fi ;;',
    '    esac',
    '  fi',
    '  sleep 1',
    'done',
    "echo '[vpanel-ssh] ERROR: sshd did not stay running' >&2",
    'tail -n 20 /var/log/vpanel-sshd.log >&2 2>/dev/null || true',
    'exit 1'
  );

  return lines.join('\n') + '\n';
}

module.exports = { buildLxcSshBootstrap };
