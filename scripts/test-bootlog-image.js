'use strict';
// Regression tests for two panel-side failures:
//   1. a running LXC server showed "start the server first" in Boot Logs
//   2. a missing KVM qcow2 aborted start instead of repairing itself
// The native sqlite dependency is stubbed so this runs without npm install.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const Module = require('module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpanel-bootlog-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.VM_DIR = path.join(tmp, 'vms');
process.env.JWT_SECRET = 'test-secret';
fs.mkdirSync(process.env.VM_DIR, { recursive: true });

const realLoad = Module._load;
Module._load = function (request) {
  if (request === 'dotenv') return { config() {} };
  if (request === 'uuid') return { v4: () => crypto.randomUUID() };
  if (request === 'better-sqlite3') {
    return class Database {
      pragma() {}
      exec() {}
      prepare() {
        return { run() {}, get() { return undefined; }, all() { return []; } };
      }
      close() {}
    };
  }
  return realLoad.apply(this, arguments);
};

const cp = require('child_process');
const realSpawn = cp.spawn;
const realSpawnSync = cp.spawnSync;
let lxcInfoText = 'State: RUNNING\n';
let lxcAttachStatus = 0;
let lxcAttachText = 'FAKE CONSOLE OUTPUT\n';
let fakeWgetContents = '';

cp.spawnSync = function (bin, args) {
  if (bin === 'which') return { status: 0, stdout: '', stderr: '' };
  if (bin === 'lxc-info') return { status: 0, stdout: lxcInfoText, stderr: '' };
  if (bin === 'lxc-attach') return { status: lxcAttachStatus, stdout: lxcAttachText, stderr: '' };
  if (bin === 'qemu-img') {
    const exists = args.some((a) => typeof a === 'string' && fs.existsSync(a));
    return { status: exists ? 0 : 1, stdout: '{}', stderr: '' };
  }
  return realSpawnSync.apply(this, arguments);
};
cp.spawn = function (bin, args) {
  if (bin === 'wget') {
    const idx = args.indexOf('-O');
    const dest = idx >= 0 ? args[idx + 1] : null;
    const child = new EventEmitter();
    child.stdin = { end() {} };
    process.nextTick(() => {
      try {
        if (dest) fs.writeFileSync(dest, fakeWgetContents);
        child.emit('close', 0);
      } catch (_) {
        child.emit('close', 1);
      }
    });
    return child;
  }
  return realSpawn.apply(this, arguments);
};

const vmService = require('../src/services/vmService');
const lxcService = require('../src/services/lxcService');
const bootLogService = require('../src/services/bootLogService');
const nodeRegistry = require('../src/services/nodeRegistry');
const realLxcBootLog = lxcService.bootLog;

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (e) {
    failures++;
    console.error('FAIL - ' + name + ': ' + e.message);
  }
}

(async () => {
  await test('running LXC boot log includes live state and console output', () => {
    lxcService.bootLog = () => '';
    lxcService.isRunning = () => true;
    lxcService.containerName = () => 'vp-test';
    lxcService.lxcArgs = (_vm, args) => args;
    lxcInfoText = 'State: RUNNING\n';
    lxcAttachStatus = 0;
    lxcAttachText = 'FAKE CONSOLE OUTPUT\n';

    const log = vmService.getBootLog({ id: 1, virt_type: 'lxc' });
    assert(log.includes('State: RUNNING'), 'expected LXC state in boot log');
    assert(log.includes('FAKE CONSOLE OUTPUT'), 'expected attached console output');
    assert(!log.includes('No container output recorded yet'), 'stale placeholder returned');
  });

  await test('stopped LXC boot log says stopped instead of generic placeholder', () => {
    lxcInfoText = 'State: STOPPED\n';
    lxcAttachStatus = 1;
    lxcAttachText = '';

    const log = vmService.getBootLog({ id: 2, virt_type: 'lxc' });
    assert(log.includes('State: STOPPED'), 'expected LXC state in boot log');
    assert(/stopped/i.test(log), 'expected status-aware message');
  });

  await test('remote VM boot log is proxied from the node agent', async () => {
    const oldGetNode = nodeRegistry.getNode;
    const oldBoot = nodeRegistry.vmBootLogOnNode;
    nodeRegistry.getNode = () => ({ id: 2, name: 'node2' });
    nodeRegistry.vmBootLogOnNode = async () => ({ ok: true, log: 'REMOTE LOG\n' });
    try {
      const log = await vmService.getBootLogAsync({ id: 3, node_id: 2, uuid: 'vm-3' });
      assert.strictEqual(log, 'REMOTE LOG\n');
    } finally {
      nodeRegistry.getNode = oldGetNode;
      nodeRegistry.vmBootLogOnNode = oldBoot;
    }
  });

  await test('missing KVM image is downloaded and reused on the next start', async () => {
    const img = path.join(process.env.VM_DIR, '4', 'disk.qcow2');
    const vm = {
      id: 4,
      name: 'kvm-test',
      img_file: img,
      img_url: 'https://images.example.invalid/ubuntu.qcow2',
      disk_size: '20G',
    };
    fakeWgetContents = 'FAKE QCOW2 IMAGE';
    assert.strictEqual(fs.existsSync(img), false);

    const first = await vmService.ensureImage(vm);
    assert.strictEqual(first, img);
    assert.strictEqual(fs.readFileSync(img, 'utf8'), fakeWgetContents);

    fakeWgetContents = 'SHOULD NOT BE DOWNLOADED AGAIN';
    const second = await vmService.ensureImage(vm);
    assert.strictEqual(second, img);
    assert.strictEqual(fs.readFileSync(img, 'utf8'), 'FAKE QCOW2 IMAGE');
  });

  await test('missing KVM image without a template URL gives an actionable error', async () => {
    const img = path.join(process.env.VM_DIR, '5', 'disk.qcow2');
    await assert.rejects(
      () => vmService.ensureImage({ id: 5, name: 'broken', img_file: img, disk_size: '20G' }),
      /No image URL is configured|Image file not found/
    );
  });

  await test('LXC boot log stream tails lxc-start.log after joining', async () => {
    lxcService.bootLog = realLxcBootLog;
    lxcInfoText = 'State: RUNNING\n';
    lxcAttachStatus = 1;
    lxcAttachText = '';

    const dir = path.join(process.env.VM_DIR, '6');
    fs.mkdirSync(dir, { recursive: true });
    const startLog = path.join(dir, 'lxc-start.log');
    fs.writeFileSync(startLog, 'OLD START LINE\n');

    const chunks = [];
    const stream = await bootLogService.createBootLogStream(
      { id: 6, virt_type: 'lxc' },
      { onData: (text, meta) => chunks.push({ text, meta }), pollInterval: 50 }
    );
    try {
      assert(chunks.some((c) => c.meta.init && c.text.includes('OLD START LINE')), 'initial snapshot missing');
      fs.appendFileSync(startLog, 'NEW START LINE\n');
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert(chunks.some((c) => c.text.includes('NEW START LINE')), 'lxc-start.log was not tailed');
    } finally {
      stream.close();
    }
  });

  Module._load = realLoad;
  cp.spawn = realSpawn;
  cp.spawnSync = realSpawnSync;

  if (failures) {
    console.error(`\n${failures} test(s) failed`);
    process.exit(1);
  }
  console.log('\nBoot log / image repair regression tests passed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
