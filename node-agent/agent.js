'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const qemu = require('./lib/qemu');
const lxc = require('./lib/lxc');
const state = require('./lib/state');
const wsrelay = require('./lib/wsrelay');

// Containers and VMs share every agent endpoint; only the engine differs. This
// picks the right one from the stored record so the panel never has to care
// which virtualization a node is running for a given machine.
function engineFor(vm) {
  return (vm && String(vm.virt_type || '').toLowerCase() === 'lxc') ? lxc : qemu;
}

// minimal .env loader (zero external deps - built-in modules only)
(function loadEnv() {
  const envPath = path.resolve(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) {
      let v = m[2].replace(/^['"]|['"]$/g, '').trim();
      process.env[m[1]] = v;
    }
  }
})();

if (process.env.AGENT_NODE_NAME) {
  try { state.setNodeMeta({ name: process.env.AGENT_NODE_NAME }); } catch (e) {}
}
if (process.env.AGENT_JOIN_CODE && !state.joinCode()) {
  try { state.setJoinCode(process.env.AGENT_JOIN_CODE); } catch (e) {}
}

const PORT = parseInt(process.env.AGENT_PORT || '3005', 10);
const TOKEN = process.env.AGENT_TOKEN || '';
const HOST = process.env.AGENT_HOST || '0.0.0.0';

qemu.ensureDirs();

function serializeVm(vm) {
  if (!vm) return null;
  const eng = engineFor(vm);
  let forwards = [];
  try { forwards = JSON.parse(vm.port_forwards || '[]'); } catch (e) {}
  const out = {
    ...vm,
    port_forwards: forwards,
    gui_mode: !!vm.gui_mode,
    start_on_boot: !!vm.start_on_boot,
    status: eng.isRunning(vm) ? 'running' : 'stopped',
    running: eng.isRunning(vm),
    virt_type: String(vm.virt_type || 'qemu').toLowerCase() === 'lxc' ? 'lxc' : 'qemu',
  };
  delete out.agent_token;
  delete out.password;
  return out;
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function auth(req) {
  if (!TOKEN) return false;
  const h = req.headers['authorization'] || '';
  const provided = h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-agent-token'] || '');
  if (!provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(TOKEN));
  // timingSafeEqual throws on length mismatch; inside the async request handler
  // that becomes an unhandledRejection and kills the agent on any wrong-length
  // token, so reject it here instead.
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const u = url.parse(req.url, true);
  const method = req.method.toUpperCase();
  const p = u.pathname.replace(/\/+$/, '') || '/';

  // ---- pre-auth: health probe (no secrets exposed) ----
  if (method === 'GET' && p === '/health') {
    return json(res, 200, { ok: true, agent: 'venlix-node', vms: state.get().vms.length, ts: Date.now() });
  }

  // ---- pre-auth: node onboarding via join key ----
  if (method === 'POST' && p === '/join') {
    try {
      const body = await readBody(req, 1 * 1024 * 1024);
      const data = JSON.parse(body.toString() || '{}');
      const givenCode = String(data.code || '').trim();
      const currentToken = process.env.AGENT_TOKEN || data.token || '';
      if (!givenCode) return json(res, 400, { ok: false, error: 'Join code is required' });
      if (state.joinCode() && givenCode !== state.joinCode()) {
        return json(res, 401, { ok: false, error: 'Invalid join code' });
      }
      // A claimed node (joinCode consumed/empty) may only be re-keyed if the
      // caller is already an authenticated agent (passed above auth normally).
      if (!state.joinCode() && !auth(req)) {
        return json(res, 401, { ok: false, error: 'Node already claimed; use an authenticated token to re-key' });
      }
      const tokenToStore = String(data.token || '').trim() || currentToken;
      if (!tokenToStore) return json(res, 400, { ok: false, error: 'A new agent token is required' });
      // Persist the new token into .env (preserving all other AGENT_* vars)
      const envPath = path.join(__dirname, '.env');
      let env = '';
      try { env = fs.readFileSync(envPath, 'utf8'); } catch (e) {}
      env = env.split('\n').filter((l) => !/^AGENT_TOKEN=/.test(l)).join('\n');
      if (env && !env.endsWith('\n')) env += '\n';
      env += 'AGENT_TOKEN=' + tokenToStore + '\n';
      // Atomic replace: a crash mid-write would corrupt .env and lose every
      // AGENT_* setting the node needs to boot and rejoin.
      const tmpPath = envPath + '.tmp';
      fs.writeFileSync(tmpPath, env, 'utf8');
      fs.renameSync(tmpPath, envPath);
      // Consume the join code so it cannot be used again.
      state.setJoinCode('');
      const s = state.get();
      const reply = { ok: true, node: { name: s.name, location: s.location } };
      json(res, 200, reply);
      // Restart so the process picks up the new token (exit 1 -> systemd on-failure restart).
      setTimeout(() => process.exit(1), 800);
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
    return;
  }

  if (!auth(req)) return json(res, 401, { ok: false, error: 'Unauthorized' });

  try {
    // ---- meta / status ----
    if (method === 'GET' && p === '/ping') {
      return json(res, 200, { ok: true, agent: 'venlix-node', version: 1 });
    }
    if (method === 'GET' && p === '/stats') {
      const s = qemu.hostStats();
      s.ip = qemu.getHostStatsOnce();
      return json(res, 200, { ok: true, stats: s });
    }
    if (method === 'GET' && p === '/usage') {
      return json(res, 200, { ok: true, usage: qemu.usage() });
    }
    if (method === 'GET' && p === '/os') {
      const s = state.get();
      return json(res, 200, { ok: true, os_list: state.osList(), os_list_lxc: s.os_list_lxc || [] });
    }
    if (method === 'POST' && p === '/os') {
      const body = await readBody(req);
      const data = JSON.parse(body.toString() || '{}');
      if (Array.isArray(data.os_list)) state.setOsList(data.os_list);
      // Container templates are a separate catalog; keep them in their own key so
      // syncing one never clears the other.
      if (Array.isArray(data.os_list_lxc)) {
        const s = state.get();
        s.os_list_lxc = data.os_list_lxc;
        state.save();
      }
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/meta') {
      const body = await readBody(req);
      const data = JSON.parse(body.toString() || '{}');
      const s = state.setNodeMeta({ name: data.name, location: data.location });
      return json(res, 200, { ok: true, node: { id: s.nodeId, name: s.name, location: s.location } });
    }
    if (method === 'POST' && p === '/infra') {
      const body = await readBody(req);
      const data = JSON.parse(body.toString() || '{}');
      const infra = state.setInfra(data);
      return json(res, 200, { ok: true, message: 'Infra config applied: ' + infra.pools.length + ' pools, ' + infra.vnets.length + ' networks, ' + infra.isos.length + ' ISOs' });
    }
    if (method === 'GET' && p === '/infra') {
      return json(res, 200, { ok: true, infra: state.infra() });
    }
    if (method === 'POST' && p === '/update') {
      const body = await readBody(req, 1 * 1024 * 1024);
      const data = JSON.parse(body.toString() || '{}');
      const repo = data.repo || process.env.AGENT_UPDATE_REPO || 'https://github.com/rgdevil54321-afk/vm-panel-.git';
      const branch = data.branch || process.env.AGENT_UPDATE_BRANCH || 'main';
      qemu.updateAgent({ repo, branch, log: (m) => process.stderr.write('[venlix-update] ' + m + '\n') });
      return json(res, 200, { ok: true, message: 'Update started on node' });
    }

    // ---- VM collection ----
    if (method === 'GET' && p === '/vms') {
      const vms = state.allVms().map(serializeVm);
      return json(res, 200, { ok: true, vms });
    }
    if (method === 'POST' && p === '/vms') {
      const body = await readBody(req);
      const data = JSON.parse(body.toString() || '{}');
      const isLxc = String(data.virt_type || '').toLowerCase() === 'lxc';
      // The panel pushes the container template catalog to a separate key, so a
      // node can hold both lists without them overwriting each other.
      const osList = isLxc ? (state.get().os_list_lxc || []) : state.osList();
      const vm = isLxc
        ? await lxc.createVm({ data, osList })
        : await qemu.createVm({ data, osList });
      if (!isLxc) {
        const created = state.getVm(vm.id);
        qemu.prepareImage(created);
      }
      return json(res, 201, { ok: true, vm: serializeVm(state.getVm(vm.id)) });
    }

    // ---- VM by id ----
    const vmMatch = p.match(/^\/vms\/([^/]+)(\/.*)?$/);
    if (vmMatch) {
      const id = decodeURIComponent(vmMatch[1]);
      const sub = vmMatch[2] || '';
      const vm = state.getVm(id);
      if (!vm) return json(res, 404, { ok: false, error: 'VM not found' });
      const eng = engineFor(vm);

      if (method === 'GET' && sub === '') return json(res, 200, { ok: true, vm: serializeVm(vm) });
      if (method === 'DELETE' && sub === '') {
        eng.removeVm(vm);
        return json(res, 200, { ok: true });
      }
      if (method === 'PATCH' && sub === '') {
        const body = await readBody(req);
        const data = JSON.parse(body.toString() || '{}');
        return json(res, 200, { ok: true, vm: serializeVm(eng.updateVm(vm, data)) });
      }
      if (method === 'POST' && sub === '/start') {
        const result = await eng.startVm(vm);
        if (result && result.ok === false) return json(res, 500, { ok: false, error: result.error || 'Failed to start' });
        return json(res, 200, { ok: true, result });
      }
      if (method === 'POST' && sub === '/stop') {
        const body = await readBody(req);
        let force = false;
        try { force = !!(JSON.parse(body.toString() || '{}').force); } catch (e) {}
        const result = await eng.stopVm(vm, force);
        if (result && result.ok === false) return json(res, 500, { ok: false, error: result.error || result.message || 'Failed to stop' });
        return json(res, 200, { ok: true, result });
      }
      if (method === 'POST' && sub === '/restart') {
        const result = await eng.restartVm(vm);
        if (result && result.ok === false) return json(res, 500, { ok: false, error: result.error || result.message || 'Failed to restart' });
        return json(res, 200, { ok: true, result });
      }
      if (method === 'POST' && sub === '/resize') {
        const body = await readBody(req);
        const data = JSON.parse(body.toString() || '{}');
        return json(res, 200, { ok: true, vm: serializeVm(eng.resizeDisk(vm, data.disk_size)) });
      }
      if (method === 'POST' && sub === '/disks') {
        const body = await readBody(req);
        const data = JSON.parse(body.toString() || '{}');
        try {
          return json(res, 201, { ok: true, vm: serializeVm(qemu.addDataDisk(vm, data)) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }
      const diskMatch = sub.match(/^\/disks\/([^/]+)\/resize$/);
      if (diskMatch && method === 'POST') {
        const body = await readBody(req);
        const data = JSON.parse(body.toString() || '{}');
        try {
          return json(res, 200, { ok: true, vm: serializeVm(qemu.growDataDisk(vm, decodeURIComponent(diskMatch[1]), data.size)) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }
      if (method === 'GET' && sub === '/status') return json(res, 200, { ok: true, status: eng.statusOf(vm), running: eng.isRunning(vm) });
      if (method === 'GET' && sub === '/stats') {
        // qemu.fullStats returns the bare stats object; lxc.fullStats wraps it to
        // keep io/net alongside. Normalise so the panel sees one shape.
        const st = await eng.fullStats(vm);
        return json(res, 200, { ok: true, stats: st && st.stats ? st.stats : st });
      }
      if (method === 'GET' && sub === '/bootlog') return json(res, 200, { ok: true, log: eng.bootLog(vm) });
      if (method === 'POST' && sub === '/bootlog/clear') return json(res, 200, eng.clearBootLog(vm));
      if (method === 'POST' && sub === '/ssh/repair') {
        if (typeof eng.ensureSshReady !== 'function') {
          return json(res, 400, { ok: false, error: 'SSH repair is only supported for LXC containers' });
        }
        const ok = await eng.ensureSshReady(vm, 120000);
        return json(res, ok ? 200 : 503, { ok, log: eng.bootLog(vm) });
      }

      if (method === 'GET' && sub === '/snapshots') {
        return json(res, 200, await qemu.listSnapshots(vm));
      }
      if (method === 'POST' && sub === '/snapshots') {
        const body = await readBody(req);
        let data = {};
        try { data = JSON.parse(body.toString() || '{}'); } catch (e) {}
        try {
          return json(res, 201, { ok: true, result: await qemu.createSnapshot(vm, data.name) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }
      const snapMatch = sub.match(/^\/snapshots\/([^/]+)(\/revert)?$/);
      if (snapMatch) {
        const sname = decodeURIComponent(snapMatch[1]);
        try {
          if (method === 'POST' && snapMatch[2]) return json(res, 200, { ok: true, result: await qemu.revertSnapshot(vm, sname) });
          if (method === 'DELETE' || method === 'POST') return json(res, 200, { ok: true, result: await qemu.deleteSnapshot(vm, sname) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (method === 'POST' && sub === '/tmate') {
        try {
          const ssh = await qemu.getTmateSsh(vm);
          return json(res, 200, { ok: true, ssh });
        } catch (e) {
          return json(res, 502, { ok: false, error: e.message });
        }
      }
      if (method === 'POST' && sub === '/tmate/regen') {
        try {
          const ssh = await qemu.regenerateTmate(vm);
          return json(res, 200, { ok: true, ssh });
        } catch (e) {
          return json(res, 502, { ok: false, error: e.message });
        }
      }
      if (method === 'POST' && sub === '/reinstall') {
        const body = await readBody(req);
        let data = {};
        try { data = JSON.parse(body.toString() || '{}'); } catch (e) {}
        try {
          const eng = engineFor(vm);
          const r = eng.rebuildVm ? await eng.rebuildVm(vm, data) : await qemu.reinstallVm(vm, data);
          return json(res, 200, r);
        } catch (e) {
          return json(res, 502, { ok: false, error: e.message });
        }
      }

      return json(res, 404, { ok: false, error: 'Unknown VM endpoint' });
    }

    return json(res, 404, { ok: false, error: 'Not found' });
  } catch (e) {
    if (e && e.message === 'Payload too large') return json(res, 413, { ok: false, error: 'Payload too large' });
    return json(res, 500, { ok: false, error: e.message });
  }
});

server.on('upgrade', (req, socket, head) => {
  wsrelay.handleUpgrade(req, socket, head, {
    auth: (r) => auth(r),
    getVncPort: (id) => {
      const vm = state.getVm(id);
      // Containers have no framebuffer: vnc_port is null, so this returns null
      // and the relay refuses the connection instead of dialling a dead port.
      if (vm && vm.vnc_port && qemu.isRunning(vm)) return vm.vnc_port;
      return null;
    },
  });
});

server.on('error', (e) => {
  process.stderr.write('[venlix-node] server failed to start: ' + (e.stack || e.message) + '\n');
  // Exit so systemd (on-failure) restarts us; otherwise EADDRINUSE leaves a
  // zombie process that serves nothing while reporting "active".
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`[venlix-node] agent listening on ${HOST}:${PORT}\n`);
});

process.on('SIGINT', () => {
  process.stdout.write('[venlix-node] shutting down\n');
  process.exit(0);
});

// systemd sends SIGTERM on stop/restart; handle it like SIGINT instead of
// letting the default action kill the process without a log line.
process.on('SIGTERM', () => {
  process.stdout.write('[venlix-node] shutting down\n');
  process.exit(0);
});

process.on('uncaughtException', (e) => {
  process.stderr.write('[venlix-node] uncaught: ' + (e.stack || e.message) + '\n');
});

// Without this handler Node's default is to crash, which is what made agents
// drop connections after any stray rejection.
process.on('unhandledRejection', (e) => {
  process.stderr.write('[venlix-node] unhandled rejection: ' + ((e && (e.stack || e.message)) || String(e)) + '\n');
});

setTimeout(() => { qemu.startOnBootAll(); lxc.startOnBootAll().catch(() => {}); }, 3000);
