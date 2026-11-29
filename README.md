<div align="center">

# ⚡ Venlix Nodes
### Multi-Node QEMU/KVM Virtual Machine Management Web Panel

[![Node.js](https://img.shields.io/badge/Node.js-v18+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Express](https://img.shields.io/badge/Express.js-000000?style=for-the-badge&logo=express&logoColor=white)](https://expressjs.com)
[![QEMU](https://img.shields.io/badge/QEMU-Virtualization-FF6600?style=for-the-badge&logo=qemu&logoColor=white)](https://www.qemu.org/)
[![SQLite](https://img.shields.io/badge/better--sqlite3-003B57?style=for-the-badge&logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3)
[![License](https://img.shields.io/badge/License-MIT-6366F1?style=for-the-badge)](LICENSE)

*A high-performance, dark glassmorphic, multi-node control panel for hosting, managing, and automating QEMU virtual servers across a cluster of hypervisor nodes.*

---

</div>

## 🌟 Highlights & Key Features

### 🎨 1. Cosmic Glassmorphism UI & Studio
- **Deep Slate Dark Design**: Modern translucent glass cards with glowing accent halo borders (`--panel-blur`, `--panel-transparency`).
- **Integrated 4K Wallpaper Browser**: Browse, search, preview, favorite, and 1-click apply high-res 4K wallpapers directly from [4kwallpapers.com](https://4kwallpapers.com/) across 15+ categories (*Anime, Space, Dark/AMOLED, Nature, Supercars, Gaming, Abstract, etc.*).
- **Interactive Sliders**: Real-time CSS Backdrop Blur (0px – 40px) and UI Transparency (0% – 100%) controls without page reloads.
- **Custom Media Backgrounds**: Upload local images or looping video backgrounds (`.mp4`, `.webm`).

### ⚡ 2. Intuitive VM Creation Wizard
- **⚡ Hardware Sizing Presets**: 1-click quick presets (*Starter, Standard, Compute/Dev, Powerhouse*).
- **Dual-Control Resource Sliders**: Real-time synchronized range sliders and inputs for vCPUs and RAM.
- **Filterable Distro Grid**: Cloud-image support for **Ubuntu** (22.04, 24.04), **Debian** (11, 12, 13), **Fedora** (40), **CentOS Stream**, **AlmaLinux**, and **Rocky Linux**.
- **Live Deployment Blueprint**: Real-time sticky summary card updating specifications and cost calculations as you configure.

### 💻 3. Next-Gen SSH Terminal & Serial Boot Logs
- **Integrated Xterm.js Console**: Responsive web terminal connecting directly to guest instances over SSH.
- **Kernel Boot & Startup Logs**: Dual-tab interface streaming live QEMU serial output, kernel messages, and cloud-init progress in real time.
- **Toolbar Utilities**: Auto-refresh toggle (3s polling), auto-scroll, and 1-click clipboard copy.

### 📁 4. High-Performance File Manager
- **Guest Agent & SSH Dual-Engine**: Ultra-fast file operations with automatic graceful fallback.
- **Accurate File Size Sizing**: Monospace human-readable formatting (`Bytes, KB, MB, GB`).
- **Large Code Editor Modal**: Fullscreen multi-line editor (`width: min(1000px, 96vw)`) with monospace fonts and UTF-8 support.
- **Multi-File Uploads**: Drag-and-drop or select multi-file uploads with payload support up to 200MB+.

### 🛡️ 5. Multi-User & Enterprise Security
- **Role-Based Access Control**: Root Administrators and Standard Users.
- **Subuser Delegation**: Assign granular per-server permissions (*Console, File Manager, Backups, Power Controls*).
- **Two-Factor Authentication (2FA)**: TOTP authenticator app support (Google Authenticator, Authy).
- **Comprehensive Audit Logs**: Real-time event timeline logging all VM power actions, logins, and permission changes.

### 💾 6. Snapshots & Cron Automation
- **Instant Disk Backups**: 1-click snapshot creation, restoration, and raw disk download.
- **Automated Scheduling**: Standard 5-field Cron automation for automatic backups, restarts, and routine maintenance.

---

## 🏗️ Architecture & Tech Stack

```text
┌─────────────────────────────────────────────────────────────┐
│                       vPanel Pro UI                         │
│   (Glassmorphism CSS • EJS Templates • Socket.IO • Xterm)   │
└──────────────────────────────┬──────────────────────────────┘
                               │ HTTP / WebSocket (Port 3001)
┌──────────────────────────────▼──────────────────────────────┐
│                    Node.js + Express Core                   │
│  (Auth Middleware • SQLite/better-sqlite3 • VM Orchestrator)│
└──────────────┬──────────────────────────────┬───────────────┘
               │                              │
┌──────────────▼──────────────┐┌──────────────▼───────────────┐
│     QEMU Hypervisor Engine  ││     vPanel Guest Agent       │
│  (-drive, -smp, -m, -netdev)││  (Python HTTP Daemon / SSH)  │
└─────────────────────────────┘└──────────────────────────────┘
```

---

## 📋 System Requirements

- **Operating System**: Linux (Ubuntu 20.04+, Debian 11+, RHEL/CentOS 9+, Fedora, Arch Linux)
- **Node.js**: v18.0.0 or higher (Node 20+ recommended)
- **Hypervisor**: QEMU (`qemu-system-x86_64`, `qemu-img`)
- **Utilities**: `cloud-image-utils` (`cloud-localds`), `wget`, `openssl`, `python3`

---

## 🚀 Quick Start & Installation

### Option 1: Automated Setup (Recommended)

```bash
# Clone the repository
git clone https://github.com/rgdevil54321-afk/vm-panel-.git
cd vm-panel-

# Run the automated installer (interactive menu)
sudo bash install.sh
```

The installer is menu-driven. Pick **1** (Install Panel), then **2** (Create Admin),
then **4** (PM2 Manager) so it survives a reboot.

Non-interactive, if you prefer driving each step yourself:

```bash
sudo bash install.sh --install       # dependencies (option 1)
sudo bash install.sh --create-admin  # admin account  (option 2)
sudo bash install.sh --pm2            # pm2 + boot     (option 4)
```

> There is no `--admin-pass` flag. Admin credentials are always prompted for
> interactively; `install.sh` takes no credential arguments.

### LXC containers

Containers are a second virtualization type alongside QEMU. They share the host
kernel, so RAM is a cgroup limit rather than a reservation and no qcow2 image or
cloud-init seed is needed. The host needs the classic LXC tools:

```bash
sudo apt-get install -y lxc lxc-templates
```

The generated config uses `lxc.autodev = 1` (the boolean that populates `/dev`).
Never use `lxc.hook.autodev` for that — it is a hook **script path**, and setting
it to `1` makes `lxc-start` try to run a program called `1`, which aborts every
start. Containers also get a private devpts instance so SSH works, and the
`/dev/net/tun` bind is optional so a node without the tun module still boots.

If a start still fails, the panel now shows the **final** `ERROR`/`WARN` lines
from `lxc-start.log` instead of the first 400 characters of DEBUG chatter. The
full log is also in the server's boot-log pane. After pulling an update, restart
the panel so the new config generator is loaded:

```bash
pm2 restart vpanel
```

Then press Start again; the config is rewritten on every start attempt.

The boot-log pane tails `lxc-start.log`/`console.log` for containers, proxies
boot logs from the owning node agent for remote servers, and shows the live LXC
state instead of a generic "start the server first" placeholder.

For KVM servers, a missing `disk.qcow2` is now repaired on start from the
server's image URL (or the matching OS template URL) and validated with
`qemu-img info` before QEMU launches. If no image URL is available, the error
tells you to reinstall that server with an OS image.

If the terminal reports **sshd not reachable**, LXC containers are repaired
automatically: opening the terminal (or pressing Start) installs
`openssh-server` if needed, writes a dedicated sshd config, generates host keys,
starts sshd directly without relying on systemd, and verifies the port. The
repair output is saved as `ssh-bootstrap.log` and shown in Boot Logs. KVM seeds
now always include `openssh-server` in cloud-init's package list.

Boot logs no longer show `Can't load config file ... client.conf: No such file
or directory`: KVM cloud-init and the LXC repair both remove dangling
`client.conf` Include lines and broken symlinks from `/etc/ssh/ssh_config*` and
`/etc/ssh/sshd_config*`. Restart an existing KVM once to regenerate its seed.

LXC **Stop / Force Stop / Restart** now verify the container with `lxc-info`
after every `lxc-stop` attempt (panel `-P` path, legacy default lxcpath, and
`-f` config form). A graceful stop that leaves the container `RUNNING` is
automatically escalated to SIGKILL, and the DB is never marked `stopped` while
the container is still up. Failures are shown in the UI instead of a false
success.

KVM power control is now just as strict. QEMU is identified by its command line
and disk path instead of trusting a pidfile that may be stale or recycled, so
Start no longer reports a dead VM as "already running" and Stop no longer kills
an unrelated process. Stop escalates to SIGKILL, kills any survivor with a stale
pidfile, waits for the SSH/agent ports to be released, and refuses to mark the
DB stopped while QEMU is still alive. Restart aborts if Stop fails instead of
launching a second QEMU on ports that are still held.

Remote-node Start / Restart / SSH repair now use multi-minute timeouts: an LXC
apt install or a KVM image download legitimately takes longer than the old 60s
proxy limit, which used to cut the operation off mid-work and leave the terminal
stuck. Shared sshx terminals also ignore the host's `ssh_config`, preventing a
dangling `client.conf` Include from printing into the guest terminal.

For remote VMs the **node agent's live status** is now queried before Start,
console join, terminal retries and terminal cleanup. A stale DB row saying
`running` no longer blocks a real start or leaves a dead terminal open after the
node or guest went away. Remote Stop also fails loudly when the owning node is
missing instead of writing a false `stopped` status. On agent boot, LXC records
are no longer sent through the QEMU autostart engine (which used to create a
disk image and steal the container's SSH port); autostart errors are logged.

Boot logs are safer too: QEMU writes the serial log in append mode, so Start
keeps its session header and Clear no longer leaves NUL-filled sparse space.
NUL bytes from older sessions are stripped from live reads/tails. Generated
cloud-init YAML now quotes every dynamic scalar, and user-supplied
`cloudinit_userdata` is merged (its `runcmd`/`packages` entries are appended)
instead of being allowed to override the panel's SSH repair. LXC SSH readiness
requires an `SSH-2.0-` banner, so an unrelated listener on the port is not
mistaken for sshd. Finally, terminal tabs reattach automatically when the socket
reconnects while another tab was active.

### Shared IPv4 via Tailscale (option 15)

Every VM runs on QEMU user-mode (slirp) networking with port forwards, so a
guest's own address is never routable from outside the node — panel and
tmate aside, you reach a VM at `node address + forwarded port`. Tailscale does
not change that, and it does not give each VM its own IP.

What it does is put the **node's** private `100.64/10` address on your tailnet.
Because port forwards bind every host address, your `shared IPv4` VMs then become
reachable from any device on the tailnet — no public IP, no inbound firewall
holes. The panel already prefers a `100.64/10` address when it builds a guest's
connect hint, so nothing needs configuring on the panel side.

```bash
sudo bash install.sh --tailscale   # or menu option 15
```

It installs Tailscale, joins a tailnet (auth key for scripted installs, or a
browser login URL), adds a `ufw allow in on tailscale0` rule if UFW is active,
and prints the resulting mesh address. DNS and subnet routes are left alone
(`--accept-dns=false --accept-routes=false`) so the mesh can never take the
panel's DNS offline or start routing someone else's subnet through the host.

Install option 1 also offers this at the end of a fresh install. It is never
mandatory, because joining a tailnet needs an auth key or a browser.

Uninstall removes Tailscale only if the installer was what installed it; a
pre-existing Tailscale is left alone.

### Option 2: Manual Installation

```bash
# 1. Clone repository and install dependencies
git clone https://github.com/rgdevil54321-afk/vm-panel-.git
cd vm-panel-
npm install

# 2. Build assets
npm run build

# 3. Create administrator account
npm run createuser

# 4. Start vPanel Pro
npm start
```

### Production Deployment with PM2

```bash
# Start cluster process
pm2 start ecosystem.config.js

# Save process list for system reboot
pm2 save
pm2 startup
```

---

## 🌐 Default Ports & Access

| Service | Default URL | Description |
| :--- | :--- | :--- |
| **Web Panel** | `http://<host_ip>:3001` | Main user dashboard and management interface |
| **REST API** | `http://<host_ip>:3001/api` | RESTful API for automation & integrations |
| **VM Port Range** | `25501 - 25600` | Dynamic host-forwarded SSH ports |
| **Agent Port Range**| `26101 - 26200` | Internal guest-daemon communication |

---

## ⚙️ Configuration Environment (`.env`)

```ini
# Panel Ports & Server
PANEL_PORT=3001
API_PORT=3002
NODE_ENV=production

# Security & Secrets
JWT_SECRET=your_super_secret_jwt_key_here
ALLOW_REGISTER=1
FORCE_TFA=0

# Storage Locations
VM_DIR=./vms
DB_PATH=./data/vpanel.db

# Automatic Port Forwarding Ranges
AUTO_PORT_MIN=25501
AUTO_PORT_MAX=25600
AUTO_AGENT_PORT_MIN=26101
AUTO_AGENT_PORT_MAX=26200
```

---

## 🔌 API Reference Overview

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/login` | Authenticate and obtain JWT bearer token |
| `GET` | `/api/vms` | List all accessible virtual machines |
| `POST` | `/api/vms/:id/action` | Trigger power action (`start`, `stop`, `restart`, `kill`) |
| `GET` | `/api/vms/:id/bootlog` | Stream kernel boot & serial output logs |
| `GET` | `/api/vms/:id/files?path=/` | List files and directories in guest filesystem |
| `GET` | `/api/vms/:id/files/download` | Download file from guest |
| `POST` | `/api/vms/:id/files/upload` | Upload binary/text file to guest |
| `GET` | `/api/wallpapers?category=all` | Browse 4K wallpaper library with search & pagination |
| `POST` | `/api/wallpapers/apply` | 1-click apply wallpaper and glassmorphism styles *(admin only)* |

### API key scopes

`vp_live_` API keys carry a `scopes` list, and it is enforced:

| Scope | Grants |
|---|---|
| `*` or `all` | Everything, including `/admin/*` routes |
| `r_*` | Read-only — `GET` and `HEAD` only |
| `w_*` | Required (any one of them) to call `POST`, `PUT`, `PATCH` or `DELETE` |

A key without a `w_` scope cannot reach `/admin/*` at all, regardless of the
owning account's role — use the panel key for admin automation. The new-key
form defaults to `r_servers`, which is read-only.

---

## 📜 License

Distributed under the MIT License. See `LICENSE` for more information.

<div align="center">
  <sub>Built with ❤️ by <a href="https://github.com/nobita329">Nobita</a> for developers and sysadmins worldwide.</sub>
</div>
