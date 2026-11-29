'use strict';
const fs = require('fs');
const path = require('path');
const logger = require('../lib/logger');
const nodeRegistry = require('./nodeRegistry');
const vmService = require('./vmService');

/**
 * Reads all current boot log content (serial boot.log + qemu.log, or the LXC
 * equivalents). Remote VMs are proxied to their node agent: the panel's local
 * vms/<id> directory only holds the DB record for those machines.
 */
async function getBootLogs(vm) {
  return vmService.getBootLogAsync(vm);
}

/**
 * Clears boot and QEMU logs for a given VM.
 */
async function clearBootLogs(vm) {
  if (vmService.isRemoteVm(vm)) {
    try {
      const node = nodeRegistry.getNode(vm.node_id);
      if (node) {
        await nodeRegistry.clearBootLogsOnNode(node, vm);
        return true;
      }
    } catch (e) {
      logger.warn(`[bootlog] Failed to clear node logs for VM ${vm.id}: ${e.message}`);
    }
  }

  const dir = vmService.vmDir(vm);
  const files = vmService.isLxc(vm)
    ? ['lxc-start.log', 'console.log', 'ssh-bootstrap.log', 'boot.log', 'qemu.log']
    : ['boot.log', 'qemu.log'];
  let ok = true;
  for (const name of files) {
    try {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
    } catch (e) {
      ok = false;
      logger.warn(`[bootlog] Failed to clear ${name} for VM ${vm.id}: ${e.message}`);
    }
  }
  return ok;
}

/**
 * Creates an active streaming tail for a VM's boot log files.
 * @param {object} vm - The VM object.
 * @param {object} options - Callbacks { onData, onError, onClose, pollInterval }
 * @returns {Promise<object>} Controller with close() method.
 */
async function createBootLogStream(vm, { onData, onError, onClose, pollInterval = 300 } = {}) {
  const dir = vmService.vmDir(vm);
  const tailFiles = [
    { file: path.join(dir, 'boot.log'), label: '' },
    { file: path.join(dir, 'qemu.log'), label: 'QEMU' },
  ];
  // LXC has no serial port. Its lxc-start.log/console.log are the equivalent
  // sources and must be tailed too, otherwise a running container shows an
  // empty boot pane forever.
  if (vmService.isLxc(vm)) {
    tailFiles.unshift(
      { file: path.join(dir, 'lxc-start.log'), label: 'LXC' },
      { file: path.join(dir, 'console.log'), label: 'LXC Console' },
      { file: path.join(dir, 'ssh-bootstrap.log'), label: 'SSH Repair' },
    );
  }

  const offsets = new Map(tailFiles.map((t) => [t.file, 0]));
  const reading = new Map(tailFiles.map((t) => [t.file, false]));
  const watchers = [];
  let closed = false;
  let timer = null;
  let remoteTimer = null;
  let lastRemoteText = '';

  let initialText = '';
  try {
    initialText = await getBootLogs(vm);
  } catch (e) {
    if (onError) onError(e);
  }
  // The viewer may have navigated away while the node agent was responding.
  if (closed) return { close() {}, checkUpdates() {} };

  lastRemoteText = initialText;
  for (const t of tailFiles) {
    try { offsets.set(t.file, fs.statSync(t.file).size); } catch (_) {}
  }
  if (onData) onData(initialText, { init: true, source: 'initial' });

  function readNewBytes(entry, onChunk, onDone) {
    const filePath = entry.file;
    let offset = offsets.get(filePath) || 0;
    if (closed || !fs.existsSync(filePath)) {
      onDone(offset);
      return;
    }
    try {
      const st = fs.statSync(filePath);
      // lxc-start truncates its log on every start; treat a shrink as a new file.
      if (st.size < offset) offset = 0;
      if (st.size === offset) {
        offsets.set(filePath, offset);
        onDone(offset);
        return;
      }
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(st.size - offset);
      try { fs.readSync(fd, buf, 0, buf.length, offset); }
      finally { fs.closeSync(fd); }
      // A live Clear on an old QEMU session leaves NUL-filled sparse space.
      // Strip it so xterm does not try to render it as control characters.
      const text = buf.toString('utf8').replace(/\0/g, '');
      offsets.set(filePath, st.size);
      onDone(st.size);
      if (text && onChunk) onChunk(entry.label ? `\n[${entry.label}] ${text}` : text);
    } catch (e) {
      offsets.set(filePath, offset);
      onDone(offset);
      if (onError) onError(e);
    }
  }

  function checkUpdates() {
    if (closed) return;
    for (const entry of tailFiles) {
      if (reading.get(entry.file)) continue;
      reading.set(entry.file, true);
      readNewBytes(entry, (chunk) => {
        if (onData) onData(chunk, { init: false, source: 'file' });
      }, (nextOffset) => {
        offsets.set(entry.file, nextOffset);
        reading.set(entry.file, false);
      });
    }
  }

  // fs.watch where possible for low latency. A directory watch also catches a
  // log file appearing after the viewer joined (e.g. the next start).
  try {
    const dirWatcher = fs.watch(dir, () => checkUpdates());
    dirWatcher.on('error', (e) => {
      logger.warn(`[bootlog] watch error on ${dir}: ${e.message}`);
      try { dirWatcher.close(); } catch (_) {}
    });
    watchers.push(dirWatcher);
  } catch (_) {}
  for (const entry of tailFiles) {
    try {
      if (!fs.existsSync(entry.file)) continue;
      const watcher = fs.watch(entry.file, () => checkUpdates());
      watcher.on('error', (e) => {
        logger.warn(`[bootlog] watch error on ${entry.file}: ${e.message}`);
        try { watcher.close(); } catch (_) {}
      });
      watchers.push(watcher);
    } catch (_) {}
  }

  // Periodic timer guarantees catch-up even if fs.watch misses events.
  timer = setInterval(checkUpdates, pollInterval);

  // Remote VMs have no local files to watch; poll the agent instead. Send the
  // result as a full reset so a previously empty placeholder is replaced.
  if (vmService.isRemoteVm(vm)) {
    remoteTimer = setInterval(async () => {
      if (closed) return;
      try {
        const text = await getBootLogs(vm);
        if (text !== lastRemoteText) {
          lastRemoteText = text;
          if (onData) onData(text, { init: true, source: 'node' });
        }
      } catch (e) {
        if (onError) onError(e);
      }
    }, Math.max(1500, pollInterval * 5));
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (remoteTimer) { clearInterval(remoteTimer); remoteTimer = null; }
    for (const watcher of watchers) { try { watcher.close(); } catch (_) {} }
    watchers.length = 0;
    if (onClose) onClose();
  }

  return { close, checkUpdates };
}

/**
 * Handle Server-Sent Events (SSE) HTTP endpoint for streaming boot logs.
 */
async function handleSseStream(req, res, vm) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const sendEvent = (event, payload) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  sendEvent('status', { status: vmService.statusOf(vm), vmId: vm.id, vmName: vm.name });

  let stream;
  try {
    stream = await createBootLogStream(vm, {
      onData: (text, meta) => {
        sendEvent('log', { text, init: !!meta.init, source: meta.source || 'boot' });
      },
      onError: (err) => {
        sendEvent('error', { message: err.message });
      },
    });
  } catch (e) {
    sendEvent('error', { message: e.message });
    res.end();
    return;
  }

  const heartbeat = setInterval(() => {
    sendEvent('heartbeat', {});
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    stream.close();
  });
}

module.exports = {
  getBootLogs,
  clearBootLogs,
  createBootLogStream,
  handleSseStream,
};
