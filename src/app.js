const express = require('express');
const http = require('http');
const path = require('path');
const cookieParser = require('cookie-parser');
const fs = require('fs');
const { Server } = require('socket.io');
const config = require('./lib/config');
const logger = require('./lib/logger');
const { settings } = require('./lib/db');
const { getUserFromReq } = require('./middleware/auth');
const vmService = require('./services/vmService');
const lxcService = require('./services/lxcService');
const nodeRegistry = require('./services/nodeRegistry');
const sshService = require('./services/sshService');
const bootLogService = require('./services/bootLogService');
const scheduleService = require('./services/scheduleService');
const planGuardService = require('./services/planGuardService');
const activity = require('./services/activityService');
const { attachVncProxy } = require('./services/vncService');

const authService = require('./services/authService');
const license = require('./lib/license');
const hostPrep = require('./lib/hostPrep');

function createWebApp() {
  const app = express();
  app.disable('x-powered-by');
  // Cache buster: changes on every panel restart so browsers reload JS/CSS
  app.set('panelBootId', Date.now().toString(36));
  app.set('view engine', 'ejs');
  app.set('views', path.join(config.root, 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json({ limit: '50mb' }));
  app.use(cookieParser());
  app.use((req, res, next) => {
    res.locals.settings = settings.all();
    res.locals.user = null;
    res.locals.panelBootId = app.get('panelBootId');
    res.locals.uploadUrl = (p) => p ? (String(p).startsWith('http') ? p : `/uploads${String(p).startsWith('/uploads') ? '' : '/'}${p}`) : '';
    next();
  });
  app.use(express.static(path.join(config.root, 'public')));
  app.use('/uploads', express.static(path.join(config.root, 'public/uploads')));

  // Branded share card for link unfurls (Discord/iMessage/Slack/Twitter).
  // Public on purpose: unfurl crawlers are never authenticated.
  app.get('/og-image.png', (req, res) => {
    try {
      const all = res.locals.settings || {};
      const png = require('./services/ogImageService').render({
        name: all['panel.name'] || 'Venlix Nodes',
        desc: all['panel.description'] || all['panel.meta_description'] || 'Fast NVMe storage, DDoS protection and private Tailscale networking.',
        accent: all['panel.accent'] || '#6366f1',
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.send(png);
    } catch (e) {
      return res.status(500).end();
    }
  });

  app.get('/og-image.svg', (req, res) => {
    const all = res.locals.settings || {};
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = esc(all['panel.name'] || 'Venlix Nodes');
    const desc = esc(all['panel.description'] || all['panel.meta_description'] || 'High-performance KVM VPS hosting with NVMe storage, DDoS protection and private Tailscale networking.');
    const accent = esc(all['panel.accent'] || '#6366f1');
    const initial = esc((all['panel.name'] || 'V').trim().charAt(0).toUpperCase());
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="Segoe UI, Arial, Helvetica, sans-serif">
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
<stop offset="0%" stop-color="#0b1020"/><stop offset="100%" stop-color="#161b33"/>
</linearGradient></defs>
<rect width="1200" height="630" fill="url(#bg)"/>
<circle cx="1060" cy="110" r="240" fill="${accent}" opacity="0.18"/>
<circle cx="140" cy="560" r="180" fill="${accent}" opacity="0.12"/>
<rect x="72" y="70" width="104" height="104" rx="24" fill="${accent}"/>
<text x="124" y="140" font-size="54" font-weight="700" fill="#fff" text-anchor="middle">${initial}</text>
<text x="200" y="128" font-size="54" font-weight="700" fill="#ffffff">${name}</text>
<text x="74" y="262" font-size="40" font-weight="600" fill="#e8ecff">Reliable KVM VPS hosting</text>
<text x="74" y="322" font-size="27" fill="#a9b2d6">${desc.slice(0, 96)}</text>
<text x="74" y="382" font-size="27" fill="#a9b2d6">${desc.slice(96, 190)}</text>
<rect x="74" y="440" width="330" height="52" rx="26" fill="${accent}" opacity="0.22"/>
<text x="239" y="475" font-size="24" font-weight="600" fill="#dfe4ff" text-anchor="middle">NVMe &#183; DDoS &#183; Tailscale</text>
<text x="74" y="560" font-size="24" fill="#7f89b5">Made By Tired MC</text>
</svg>`;
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(svg);
  });

  // expose auth for middleware
  const { optionalAuth } = require('./middleware/auth');
  app.use(optionalAuth);
  const { i18nMiddleware } = require('./lib/i18n');
  app.use(i18nMiddleware);

  // ---- Weekly license gate ----
  // The license page + its submit endpoint stay reachable while locked;
  // everything else redirects to /license until a valid key is entered.
  app.use('/', require('./routes/license'));
  app.post('/api/license/submit', license.submitLicense);
  app.use(license.webGate);

  app.get('/', (req, res) => res.redirect(req.user ? '/dashboard' : '/login'));
  app.use('/', require('./routes/webAuth'));
  app.use('/', require('./routes/webUser'));
  app.use('/', require('./routes/webSshx'));
  app.use('/', require('./routes/webAdmin'));
  // Admin views call JSON endpoints without an /api prefix (VP.api('/admin/...')).
  // Mount the API router at the root as well; page routes above take precedence.
  app.use('/', require('./routes/api'));
  app.use('/api', require('./routes/api'));

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    res.status(404).render('error/404', {
      code: 404, title: 'Not Found', message: 'The page you are looking for does not exist.',
      settings: settings.all(), user: req.user || null,
    });
  });
  app.use((err, req, res, next) => {
    logger.error('[panel] web error: ' + (err.stack || err.message));
    if (req.path.startsWith('/api/')) return res.status(500).json({ error: err.message || 'Server error' });
    res.status(500).render('error/404', {
      code: 500, title: 'Server Error', message: err.message || 'An unexpected error occurred.',
      settings: settings.all(), user: req.user || null,
    });
  });
  return app;
}

function createApiApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50mb' }));
  app.use(cookieParser());
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.post('/api/license/submit', license.submitLicense);
  app.use(license.apiGate);
  app.use('/api', require('./routes/api'));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}

// ---------------- Persistent multi-terminal sessions ----------------
// Sessions live server-side and survive client reconnects: output is buffered
// and replayed on attach, so refreshing the page or switching tabs never loses
// the running shell. Multiple terminal tabs per VM are supported.
const terminalSessions = new Map(); // vmId -> Map(sessionId -> session)
const MAX_SESSIONS_PER_VM = 4;
const BUFFER_MAX_BYTES = 256 * 1024;
const IDLE_CLOSE_MS = 15 * 60 * 1000;

function sessionsFor(vmId) {
  if (!terminalSessions.has(vmId)) terminalSessions.set(vmId, new Map());
  return terminalSessions.get(vmId);
}

function findSession(sessionId) {
  for (const m of terminalSessions.values()) {
    const s = m.get(sessionId);
    if (s) return s;
  }
  return null;
}

function closeSession(session, reason) {
  if (!session || session.closed) return;
  session.closed = true;
  try { if (session.stream) session.stream.end(); } catch (_) {}
  try { if (session.conn) session.conn.end(); } catch (_) {}
  for (const s of session.clients) {
    try { s.emit('console:close', { sessionId: session.id, reason: reason || 'closed' }); } catch (_) {}
    if (s.data.sessions) s.data.sessions.delete(session.id);
  }
  session.clients.clear();
  const m = terminalSessions.get(session.vmId);
  if (m) {
    m.delete(session.id);
    if (m.size === 0) terminalSessions.delete(session.vmId);
  }
}

async function gcTerminalSessions() {
  const now = Date.now();
  for (const [vmId, m] of Array.from(terminalSessions.entries())) {
    let running = false;
    try {
      const vm = vmService.getVm(vmId);
      // Remote VMs must be checked on their node: the DB row can still say
      // "running" long after the agent or guest died.
      running = vm ? (await vmService.resolveStatus(vm)) === 'running' : false;
    } catch (_) { running = false; }
    for (const session of Array.from(m.values())) {
      const idle = now - session.lastActivity;
      if (session.closed || !running || (session.clients.size === 0 && idle > IDLE_CLOSE_MS)) {
        closeSession(session, !running ? 'server-stopped' : 'idle-timeout');
      }
    }
    if (m.size === 0) terminalSessions.delete(vmId);
  }
}
setInterval(() => { gcTerminalSessions().catch(() => {}); }, 30 * 1000).unref();

function attachConsoleSocket(io) {
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.headers?.cookie?.split(';').find((c) => c.trim().startsWith('token='))?.split('=')[1];
      const user = token ? authService.verifyToken(token) : null;
      if (!user) return next(new Error('Not authenticated'));
      socket.data.user = authService.findById(Number(user.sub));
      if (!socket.data.user || socket.data.user.suspended) return next(new Error('Not authenticated'));
      next();
    } catch (e) {
      next(new Error('Not authenticated'));
    }
  });

  io.on('connection', (socket) => {
    socket.data.sessions = new Set(); // session ids this socket is attached to

    function detachFrom(session) {
      if (!session) return;
      session.clients.delete(socket);
      socket.data.sessions.delete(session.id);
      session.lastActivity = Date.now();
    }

    function attach(session, { replay = true } = {}) {
      session.clients.add(socket);
      socket.data.sessions.add(session.id);
      session.lastActivity = Date.now();
      const hasBuffer = replay && session.buffer.length > 0;
      if (hasBuffer) {
        socket.emit('console:buffer', { sessionId: session.id, text: session.buffer.join('') });
      }
      socket.emit('console:ready', {
        sessionId: session.id,
        cols: session.cols || socket.data.cols || 80,
        rows: session.rows || socket.data.rows || 24,
        replayed: !!hasBuffer,
      });
      try { session.stream.setWindow(session.rows || 24, session.cols || 80); } catch (_) {}
    }

    // All payload handlers default to {} : a client emit with no payload would
    // otherwise throw in the destructure, and that sync throw escapes into the
    // ws message path (uncaughtException + a broken connection).
    socket.on('console:join', async ({ vmId, terminalId, reattach } = {}) => {
      const vid = parseInt(vmId, 10);
      const vm = vmService.getVm(vid);
      if (!vm || !vmService.canAccess(socket.data.user, vm, 'console')) {
        socket.emit('console:error', 'Access denied or server not found');
        return;
      }
      // A stale DB "running" flag must not hide a remote VM that died on its
      // node: the agent is the source of truth for remote live state.
      if ((await vmService.resolveStatus(vm)) !== 'running') {
        socket.emit('console:offline');
        return;
      }

      const m = sessionsFor(vid);

      // 1) Reattach: same terminal id, or any live session for this VM.
      //    This is what makes reconnects instant and lossless.
      if (reattach) {
        let session = (terminalId && m.get(terminalId)) || null;
        if (!session) {
          for (const s of m.values()) {
            if (!s.closed) { session = s; break; }
          }
        }
        if (session && !session.closed) {
          attach(session, { replay: true });
          return;
        }
      } else if (terminalId && m.get(terminalId) && !m.get(terminalId).closed) {
        // Explicit re-join of a known session (e.g. switching tabs)
        attach(m.get(terminalId), { replay: true });
        return;
      }

      // 2) Create a brand new session
      if (m.size >= MAX_SESSIONS_PER_VM) {
        let evicted = false;
        for (const s of Array.from(m.values())) {
          if (s.clients.size === 0) { closeSession(s, 'evicted'); evicted = true; break; }
        }
        if (!evicted) {
          socket.emit('console:error', 'Maximum terminal sessions reached for this server');
          return;
        }
      }

      const sid = terminalId || ('t' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      if (!socket.data.pendingJoins) socket.data.pendingJoins = new Set();
      const joinToken = sid + ':' + Date.now();
      socket.data.pendingJoins.add(joinToken);
      let lastWaitingAt = 0;
      let loggedFirstError = false;
      // Cloud-init can take several minutes on a cold KVM image; do not give up
      // while sshd is still being installed.
      const waitBudgetMs = 300000;
      const startTs = Date.now();
      const deadline = Date.now() + waitBudgetMs;
      socket.emit('console:waiting', { error: '', deadline, total: waitBudgetMs, sessionId: sid });

      // A failed attempt on a VM hosted here costs readyTimeout + retryDelay +
      // (worst case) shellTimeout. Loopback dials fail fast, so use tight values:
      // the terminal latches onto the guest as soon as sshd is ready instead of
      // waiting out long timeouts every round. Remote nodes keep the more
      // forgiving values (their network round-trip is real).
      const localVm = (Number(vm.node_id) || 1) === 1;

      // LXC has no cloud-init. A container created before the SSH fix can be
      // RUNNING with no sshd at all, so repair it here instead of making the
      // customer stare at "sshd not reachable" for five minutes.
      if (vmService.isLxc(vm)) {
        let repaired = true;
        try {
          if (localVm) {
            repaired = await lxcService.ensureSshReady(vm, 30000);
          } else {
            const node = nodeRegistry.getNode(vm.node_id);
            if (!node) throw new Error('Node not found for this container');
            const result = await nodeRegistry.repairSshOnNode(node, vm);
            repaired = !!(result && result.ok);
          }
        } catch (e) {
          logger.warn(`[console] vm ${vid} SSH repair failed: ${(e && e.message) || e}`);
          repaired = false;
        }
        if (!socket.connected || !socket.data.pendingJoins.has(joinToken)) return;
        if (!repaired) {
          socket.emit('console:waiting', {
            error: 'sshd repair did not finish; check Boot Logs for ssh-bootstrap.log',
            deadline,
            total: waitBudgetMs,
            sessionId: sid,
          });
        }
      }

      sshService.shellStreamWithRetry(vm, {
        maxRetries: 0,
        retryDelay: localVm ? 1000 : 2500,
        readyTimeout: localVm ? 2500 : 5000,
        shellTimeout: localVm ? 5000 : 10000,
        deadline,
        onError: (err) => {
          const now = Date.now();
          if (now - lastWaitingAt < 3000) return;
          lastWaitingAt = now;
          // First failure only: without this the panel log says nothing at all
          // about a terminal that never connects, and the reason has to be
          // guessed at from the browser. Include the dialled target, since a
          // wrong host is the failure that actually happens.
          if (!loggedFirstError) {
            loggedFirstError = true;
            const t = sshService.sshTarget(vm);
            logger.warn(`[console] vm ${vid} (node ${vm.node_id || 1}) ssh to ${t.host}:${t.port} failed: ${(err && err.message) || err}`);
          }
          if (socket.connected && socket.data.pendingJoins.has(joinToken)) {
            socket.emit('console:waiting', { error: (err && err.message) ? err.message : String(err), deadline, total: waitBudgetMs, sessionId: sid });
          }
        },
        shouldContinue: async () => socket.connected && socket.data.pendingJoins.has(joinToken)
          && (await vmService.resolveStatus(vm)) === 'running',
      })
        .then(({ conn, stream }) => {
          if (!socket.connected || !socket.data.pendingJoins.has(joinToken)) {
            try { stream.end(); } catch (_) {}
            try { conn.end(); } catch (_) {}
            return;
          }
          socket.data.pendingJoins.delete(joinToken);
          const session = {
            id: sid,
            vmId: vid,
            conn,
            stream,
            buffer: [],
            bufferBytes: 0,
            rows: socket.data.rows || 24,
            cols: socket.data.cols || 80,
            clients: new Set(),
            lastActivity: Date.now(),
            closed: false,
          };
          // A racing join with the same terminal id may have created this
          // session already; set() would orphan the old one -- still streaming
          // but unreachable by findSession/GC/closeSession.
          const prev = sessionsFor(vid).get(sid);
          if (prev && prev !== session) closeSession(prev, 'replaced');
          sessionsFor(vid).set(sid, session);
          stream.on('data', (d) => {
            if (session.closed) return;
            const text = d.toString('utf8');
            session.buffer.push(text);
            session.bufferBytes += Buffer.byteLength(text);
            while (session.bufferBytes > BUFFER_MAX_BYTES && session.buffer.length > 1) {
              session.bufferBytes -= Buffer.byteLength(session.buffer[0]);
              session.buffer.shift();
            }
            session.lastActivity = Date.now();
            for (const c of session.clients) {
              try { c.emit('console:data', { sessionId: sid, text }); } catch (_) {}
            }
          });
          const onEnd = () => closeSession(session, 'stream-closed');
          stream.on('close', onEnd);
          stream.on('error', onEnd);
          // The transport can die without the channel ever emitting close (node
          // reboot, reset connection, network drop). Only the stream was
          // watched, so the session stayed "live" server-side, the tab kept
          // claiming to be connected, and it lingered until the idle sweep.
          // closeSession is idempotent, so racing with onEnd is fine.
          try {
            conn.on('error', () => closeSession(session, 'conn-closed'));
            conn.on('close', () => closeSession(session, 'conn-closed'));
            conn.on('end', () => closeSession(session, 'conn-closed'));
          } catch (_) {}
          try { stream.setWindow(session.rows, session.cols); } catch (_) {}
          attach(session, { replay: false });
        })
        .catch((e) => {
          if (socket.data.pendingJoins) socket.data.pendingJoins.delete(joinToken);
          const cancelled = /Connection cancelled/.test(String((e && e.message) || e));
          if (!cancelled) {
            const t = sshService.sshTarget(vm);
            logger.warn(`[console] vm ${vid} (node ${vm.node_id || 1}) gave up on ${t.host}:${t.port} after ${Math.round((Date.now() - startTs) / 1000)}s: ${(e && e.message) || e}`);
          }
          if (!socket.connected) return;
          if (!vmService.isRunning(vm)) {
            socket.emit('console:offline');
          } else {
            const hint = vmService.isLxc(vm)
              ? ' Check Boot Logs for ssh-bootstrap.log; sshd may need a repair.'
              : ' Check Boot Logs; cloud-init may still be installing openssh-server.';
            socket.emit('console:error', 'SSH connection failed: ' + e.message + hint);
          }
        });
    });

    socket.on('console:leave', () => {
      for (const sid of Array.from(socket.data.sessions)) {
        detachFrom(findSession(sid));
      }
    });

    socket.on('console:kill', ({ sessionId } = {}) => {
      const s = sessionId && findSession(sessionId);
      if (!s) return;
      // Session ids are client-chosen and findSession searches every VM, so
      // without this gate any authenticated user could kill another user's
      // terminal by guessing its id.
      const vm = vmService.getVm(s.vmId);
      if (!vm || !vmService.canAccess(socket.data.user, vm, 'console')) return;
      closeSession(s, 'killed');
    });

    socket.on('console:input', ({ sessionId, data } = {}) => {
      if (!sessionId || typeof data !== 'string' || !data) return;
      const s = findSession(sessionId);
      if (s && !s.closed && s.clients.has(socket)) {
        try { s.stream.write(data); } catch (_) {}
        s.lastActivity = Date.now();
      }
    });

    socket.on('console:resize', ({ sessionId, cols, rows } = {}) => {
      cols = Math.max(20, Math.min(500, parseInt(cols, 10) || 80));
      rows = Math.max(5, Math.min(300, parseInt(rows, 10) || 24));
      socket.data.cols = cols;
      socket.data.rows = rows;
      const s = sessionId && findSession(sessionId);
      if (s && !s.closed && s.clients.has(socket)) {
        s.cols = cols;
        s.rows = rows;
        try { s.stream.setWindow(rows, cols); } catch (_) {}
      }
    });

    socket.on('bootlog:join', async ({ vmId } = {}) => {
      const joinSeq = (socket.data.bootLogJoinSeq || 0) + 1;
      socket.data.bootLogJoinSeq = joinSeq;
      const vm = vmService.getVm(parseInt(vmId, 10));
      if (!vm || !vmService.canAccess(socket.data.user, vm, 'console')) {
        socket.emit('bootlog:error', 'Access denied or server not found');
        return;
      }
      if (socket.data.bootLogStream) {
        socket.data.bootLogStream.close();
        socket.data.bootLogStream = null;
      }
      socket.emit('bootlog:ready', {
        vmId: vm.id,
        status: vm.status,
        isRunning: vmService.isRunning(vm),
      });
      try {
        const stream = await bootLogService.createBootLogStream(vm, {
          onData: (text, meta) => {
            socket.emit('bootlog:data', {
              text,
              init: !!meta.init,
              source: meta.source || 'boot',
              vmId: vm.id,
            });
          },
          onError: (e) => socket.emit('bootlog:error', e.message),
          onClose: () => socket.emit('bootlog:close', { vmId: vm.id }),
        });
        // A leave/another join may have arrived while the node agent replied.
        if (socket.data.bootLogJoinSeq !== joinSeq || !socket.connected) {
          stream.close();
        } else {
          socket.data.bootLogStream = stream;
        }
      } catch (e) {
        socket.emit('bootlog:error', e.message);
      }
    });

    socket.on('bootlog:leave', () => {
      socket.data.bootLogJoinSeq = (socket.data.bootLogJoinSeq || 0) + 1;
      if (socket.data.bootLogStream) {
        socket.data.bootLogStream.close();
        socket.data.bootLogStream = null;
      }
    });

    socket.on('bootlog:clear', async ({ vmId } = {}) => {
      const vm = vmService.getVm(parseInt(vmId, 10));
      if (!vm || !vmService.canAccess(socket.data.user, vm, 'console')) {
        socket.emit('bootlog:error', 'Access denied or server not found');
        return;
      }
      const ok = await bootLogService.clearBootLogs(vm);
      if (ok) socket.emit('bootlog:cleared', { vmId: vm.id });
      else socket.emit('bootlog:error', 'Could not clear boot logs on this node');
    });

    socket.on('disconnect', () => {
      socket.data.joining = null;
      socket.data.bootLogJoinSeq = (socket.data.bootLogJoinSeq || 0) + 1;
      // Detach but KEEP sessions alive so reconnects replay the buffer.
      for (const sid of Array.from(socket.data.sessions)) {
        detachFrom(findSession(sid));
      }
      if (socket.data.bootLogStream) {
        socket.data.bootLogStream.close();
        socket.data.bootLogStream = null;
      }
    });
  });
}

function bootstrap() {
  for (const d of [
    config.vmDir,
    config.uploads.dir, config.uploads.logo, config.uploads.favicon,
    config.uploads.background, config.uploads.music, config.uploads.avatar, config.uploads.backup,
    path.join(config.root, 'data'),
    path.join(config.root, 'storage/logs'),
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Apply the host overcommit policy before anything can start a VM; without it
  // QEMU refuses to reserve guest RAM larger than the host's free memory.
  try { hostPrep.ensureMemoryOvercommit(); } catch (e) { logger.warn('[host] overcommit: ' + e.message); }
  try { hostPrep.warnIfNoSwap(); } catch (_) { /* informational only */ }
  try { hostPrep.protectPanelProcess(); } catch (e) { logger.warn('[host] oom: ' + e.message); }

  scheduleService.loadAll();
  planGuardService.start();
  license.startTick();
  try {
    require('./services/expiryService').start(parseInt(process.env.EXPIRY_CHECK_MS || '60000', 10));
  } catch (e) {
    logger.warn('[panel] expiry watchdog: ' + e.message);
  }
  const dbTransfer = require('./services/dbTransferService');
  // Daily DB transfer code (panel restarts are also covered by server.js handlers)
  const DAY_MS = 24 * 60 * 60 * 1000;
  setTimeout(() => { dbTransfer.daily().catch(() => {}); }, 20 * 60 * 1000); // first run 20min after boot
  setInterval(() => { dbTransfer.daily().catch(() => {}); }, DAY_MS);
  try {
    require('./services/discordGateway').sync();
  } catch (_) { /* gateway optional */ }
  nodeRegistry.startHeartbeat(parseInt(process.env.NODE_HEARTBEAT_MS || '8000', 10));

  const webApp = createWebApp();
  const apiApp = createApiApp();

  const webServer = http.createServer(webApp);
  const io = new Server(webServer, {
    allowEIO3: true, // accept an older cached socket.io client instead of rejecting the handshake
    maxHttpBufferSize: 1e7,
    pingInterval: 10000,
    pingTimeout: 25000,
    cors: { origin: '*' }
  });
  attachConsoleSocket(io);
  attachVncProxy(webServer);

  // Auto-seed admin if none exists
  try {
    if (authService.countAdmins() === 0) {
      const username = process.env.ADMIN_USERNAME || 'admin';
      const email = process.env.ADMIN_EMAIL || 'admin@venlix.local';
      const password = process.env.ADMIN_PASSWORD || 'admin12345';
      const user = authService.createUser({ username, email, password, name: 'Administrator', role: 'admin', verified: true });
      const { db } = require('./lib/db');
      db.prepare('UPDATE users SET root_admin = 1 WHERE id = ?').run(user.id);
      logger.info(`[panel] auto-seeded initial admin: ${username} (${email})`);
    }
  } catch (e) {
    logger.warn('[panel] auto-seed admin: ' + e.message);
  }

  webServer.listen(config.panelPort, '0.0.0.0', () => {
    logger.info(`[panel] Venlix Nodes web running on http://0.0.0.0:${config.panelPort}`);
  });
  apiApp.listen(config.apiPort, '0.0.0.0', () => {
    logger.info(`[panel] Venlix Nodes API running on http://0.0.0.0:${config.apiPort}/api`);
  });

  // Autostart VMs flagged to start on boot
  setTimeout(() => vmService.startOnBootAll(), 3000);

  return { webServer, io, apiApp };
}

module.exports = { bootstrap, createWebApp, createApiApp };
