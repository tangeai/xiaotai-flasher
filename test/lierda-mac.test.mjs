import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { canUseLierdaMacUsb, requestLierdaMacAtPort } from '../src/lierda-mac.mjs';
import { requestLierdaDownloadMode, selectLierdaDownloadPort, waitForLierdaDownloadPort } from '../src/lierda-serial.mjs';
import { connectLierda } from '../src/lierda.mjs';
import { downloadPort, useSyntheticAgent } from './fixtures/lierda-port.mjs';
import {
  getLierdaFlashPlan, getLierdaHardwareProfile, matchLierdaDeviceLayout, parseLierdaPackage,
} from '../src/lierda-package.mjs';
import { decemberPmBase, makeHmFixture, makePmFixture, simulateHmFlash } from './fixtures/lierda-hm.mjs';

function runtime(identity = 'Lierda, F9D_A F9D_A_V0101', disconnectAt) {
  const sent = [];
  const claims = [];
  let pending;
  const at = { interfaceNumber: 3, alternate: {
    interfaceClass: 255, interfaceSubclass: 0, interfaceProtocol: 3, endpoints: [
      { type: 'interrupt', direction: 'in', endpointNumber: 6 },
      { type: 'bulk', direction: 'in', endpointNumber: 5, packetSize: 512 },
      { type: 'bulk', direction: 'out', endpointNumber: 11 },
    ],
  } };
  const device = {
    vendorId: 0x3505, productId: 3, opened: false,
    configuration: { interfaces: [
      { interfaceNumber: 0, alternate: { ...at.alternate, interfaceClass: 224 } },
      { interfaceNumber: 2, alternate: { ...at.alternate, interfaceProtocol: 4 } }, at,
      { interfaceNumber: 4, alternate: { ...at.alternate, interfaceProtocol: 6 } },
    ] },
    async open() { this.opened = true; },
    async claimInterface(index) { claims.push(index); },
    async controlTransferOut(setup, data) {
      assert.equal(setup.index, 3);
      if (setup.request === 0x20) assert.deepEqual([...data], [0, 194, 1, 0, 0, 0, 8]);
      else assert.equal(setup.request, 0x22);
      return { status: 'ok' };
    },
    transferIn(endpoint, length) {
      assert.deepEqual([endpoint, length], [5, 512]);
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    },
    async transferOut(endpoint, bytes) {
      assert.equal(endpoint, 11);
      const command = new TextDecoder().decode(bytes);
      sent.push(command);
      if (sent.length === disconnectAt) {
        this.opened = false;
        pending.reject(new DOMException('disconnected', 'NotFoundError'));
        return { status: 'ok', bytesWritten: bytes.length };
      }
      const reply = command === 'ATI\r\n' ? identity + '\r\nOK\r\n' : 'OK\r\n';
      const data = new TextEncoder().encode('--' + reply + '--');
      pending.resolve({ status: 'ok', data: new DataView(data.buffer, 2, data.length - 4) });
      return { status: 'ok', bytesWritten: bytes.length };
    },
    async close() {
      this.opened = false;
      pending?.reject(new DOMException('closed', 'NetworkError'));
    },
  };
  const nav = { platform: 'MacIntel', serial: {}, usb: {
    async requestDevice(options) {
      assert.deepEqual(options.filters, [{ vendorId: 0x3505, productId: 3 }]);
      return device;
    },
    async getDevices() { return [device]; },
  } };
  return { nav, device, at, claims, sent };
}

test('USB entry requires macOS, Web Serial and WebUSB, and does not access USB on Windows', async () => {
  const { nav } = runtime();
  assert.ok(canUseLierdaMacUsb(nav));
  assert.ok(canUseLierdaMacUsb({ ...nav, userAgentData: { platform: 'macOS' } }));
  assert.equal(canUseLierdaMacUsb({ ...nav, serial: undefined }), false);
  assert.equal(canUseLierdaMacUsb({ ...nav, usb: undefined }), false);
  const windows = { ...nav, userAgentData: { platform: 'Windows' }, get usb() { assert.fail(); } };
  await assert.rejects(requestLierdaMacAtPort(windows), /USB AT/);
  const spoofed = { platform: 'Win32', userAgentData: { platform: 'macOS' }, get usb() { assert.fail(); } };
  assert.equal(canUseLierdaMacUsb(spoofed), false);
  await assert.rejects(requestLierdaMacAtPort(spoofed), /USB AT/);
});

test('Mac verifies only Mobile AT, reboots once and requires real USB removal before QDLoader', async t => {
  testPlatform(t, 'MacIntel');
  const { nav, device, claims, sent } = runtime();
  const atPort = await requestLierdaMacAtPort(nav);
  assert.deepEqual(await requestLierdaDownloadMode(atPort), { acknowledged: true });
  assert.deepEqual(sent, ['AT\r\n', 'ATI\r\n', 'AT+ECRST=delay,599\r\n']);
  assert.deepEqual(claims, [3]);
  assert.equal(device.opened, false);
  const qd = downloadPort();
  const serial = { getPorts: async () => [qd], requestPort: async () => qd };
  const handoff = { atPort, previousPorts: [] };
  await assert.rejects(selectLierdaDownloadPort(serial, handoff), /尚未断开/);
  nav.usb.getDevices = async () => [];
  assert.equal(await waitForLierdaDownloadPort(serial, handoff), qd);
  await assert.rejects(selectLierdaDownloadPort(serial, { ...handoff, previousPorts: [qd] }), /切换前/);
});

test('Mac accepts removal before the last OK, but never treats an unplug during ATI as a reboot', async () => {
  for (const after of [2, 3]) {
    const { nav, sent } = runtime('Lierda', after);
    const attempt = requestLierdaDownloadMode(await requestLierdaMacAtPort(nav));
    if (after === 2) await assert.rejects(attempt, /已断开/);
    else assert.deepEqual(await attempt, { acknowledged: false });
    assert.equal(sent.length, after);
  }
});

test('Mac accepts a reboot during USB close without swallowing a real close failure', async () => {
  for (const removed of [true, false]) {
    const { nav, device } = runtime();
    const error = new DOMException('USB close', removed ? 'NotFoundError' : 'NetworkError');
    device.close = async () => { device.opened = !removed; throw error; };
    const attempt = requestLierdaDownloadMode(await requestLierdaMacAtPort(nav));
    if (removed) assert.deepEqual(await attempt, { acknowledged: true });
    else await assert.rejects(attempt, reason => reason === error);
  }
});

test('Mac rejects other devices, missing or ambiguous AT endpoints and busy interfaces before AT', async () => {
  const bad = [
    ({ device }) => { device.productId = 1; },
    ({ device, at }) => { device.configuration.interfaces.push(at); },
    ({ at }) => { at.alternate.interfaceProtocol = 4; },
    ({ at }) => { at.alternate.endpoints.pop(); },
    ({ device }) => { device.claimInterface = async () => { throw new Error('busy'); }; },
  ];
  for (const change of bad) {
    const sample = runtime();
    change(sample);
    await assert.rejects(async () => requestLierdaDownloadMode(await requestLierdaMacAtPort(sample.nav)), /USB AT/);
    assert.deepEqual(sample.sent, []);
    assert.equal(sample.device.opened, false);
  }
});

test('Mac never reboots on a failed ATI identity or a partial transfer', async () => {
  const { nav, device, sent } = runtime('Other vendor');
  await assert.rejects(requestLierdaDownloadMode(await requestLierdaMacAtPort(nav)), /ATI/);
  assert.deepEqual(sent, ['AT\r\n', 'ATI\r\n']);
  assert.equal(device.opened, false);
  device.transferOut = async () => ({ status: 'ok', bytesWritten: 1 });
  await assert.rejects(requestLierdaDownloadMode(await requestLierdaMacAtPort(nav)), /USB AT/);
  assert.equal(device.opened, false);
});

function testPlatform(t, platform, pins) {
  useSyntheticAgent(t, pins);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  });
  const nav = { platform };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: nav });
  return nav;
}

// The device sees a byte stream. A host write boundary need not be a command boundary.
function streamPort({ onPart, onReply, flash } = {}) {
  const port = downloadPort(Buffer.alloc(240, 0xa5), { flash });
  const open = port.open.bind(port);
  port.dataFrames = [];
  port.open = async options => {
    await open(options);
    const output = port.writable;
    if (onReply) port.readable = port.readable.pipeThrough(new TransformStream({
      transform(bytes, controller) { return onReply(bytes, controller, flash); },
    }));
    let frame;
    let offset = 0;
    port.writable = new WritableStream({ async write(bytes) {
      if (!frame && bytes[0] === 0x32) {
        frame = Buffer.alloc(12 + Buffer.from(bytes).readUIntLE(4, 3));
        offset = 0;
      }
      if (frame) {
        if (flash?.programming) {
          assert.ok(frame.length <= 60);
          assert.equal(bytes.length, frame.length);
        }
        onPart?.(bytes);
        frame.set(bytes, offset);
        offset += bytes.length;
        if (offset < frame.length) return;
        bytes = frame;
        port.dataFrames.push(frame);
        frame = undefined;
      }
      const writer = output.getWriter();
      try { await writer.write(bytes); } finally { writer.releaseLock(); }
    } });
  };
  return port;
}

test('only Mac may continue after a DTR control failure, and must still verify the device', async t => {
  const nav = testPlatform(t, 'Win32');
  const port = streamPort();
  const error = new DOMException('Failed to set control signals', 'NetworkError');
  port.setSignals = async () => { throw error; };
  await assert.rejects(connectLierda(port), e => e === error);
  assert.deepEqual(port.commands, []);
  nav.platform = 'MacIntel';
  const session = await connectLierda(port);
  assert.match(session.lierdaCompatibilityIssue, /引导程序/);
  await session.close();
  port.connected = false;
  await assert.rejects(connectLierda(port), e => e === error);
});

test('Mac paces DLBOOT writes and accepts a delayed partial reply without changing or resending frames', async t => {
  const nav = testPlatform(t, 'Win32');
  const sizes = [];
  const windows = streamPort({ onPart: bytes => sizes.push(bytes.length) });
  await (await connectLierda(windows)).close();
  assert.deepEqual(sizes, [284, 50044]);

  nav.platform = 'MacIntel';
  sizes.length = 0;
  let delayed = false;
  const mac = streamPort({
    onPart: bytes => sizes.push(bytes.length),
    async onReply(bytes, sink) {
      if (delayed || bytes[0] !== 0x32) return sink.enqueue(bytes);
      delayed = true;
      sink.enqueue(bytes.subarray(0, 2));
      await new Promise(resolve => setTimeout(resolve, 1100));
      sink.enqueue(bytes.subarray(2));
    },
  });
  await (await connectLierda(mac)).close();
  assert.ok(delayed);
  assert.deepEqual(sizes.slice(0, 5), [64, 64, 64, 64, 28]);
  assert.ok(sizes.every(size => size > 0 && size <= 64));
  assert.deepEqual(mac.dataFrames, windows.dataFrames);
  assert.deepEqual(mac.commands, windows.commands);
});

test('Mac stops on an incomplete data reply, without fetching device memory or sending the frame again', async t => {
  testPlatform(t, 'MacIntel');
  const port = streamPort({
    onReply(bytes, sink) { sink.enqueue(bytes[0] === 0x32 ? bytes.subarray(0, 2) : bytes); },
  });
  await assert.rejects(connectLierda(port), /DLBOOT .*0x32.*2\/6/);
  assert.equal(port.dataFrames.length, 1);
  assert.deepEqual(port.reads, []);
  assert.equal(port.writable, null);
  assert.equal(port.readable, null);
});

test('cancelling a Mac transfer stops before the next part and releases the port', async t => {
  testPlatform(t, 'MacIntel');
  const controller = new AbortController();
  let count = 0;
  const port = streamPort({ onPart() { if (++count === 2) controller.abort(); } });
  await assert.rejects(connectLierda(port, { signal: controller.signal }), e => e === controller.signal.reason);
  assert.equal(count, 2);
  assert.deepEqual(port.dataFrames, []);
  assert.equal(port.writable, null);
  assert.equal(port.readable, null);
});

const internalUid = Buffer.from('21c5951cdb97a084', 'hex');

async function macSession(t, { model = 'pro-f9', installed, factory = false, resize = false,
  onReply, recovery, macRecovery, uid = internalUid, hmBase = factory ? 'F9D_A' : '1.7.0' } = {}) {
  // Preserve asynchronous transfers without waiting for thousands of simulated
  // writes. The connection tests above use real inter-part and reply timers.
  // A tracked timer mock retains callbacks for every short serial frame.
  const nativeTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) =>
    ms === 1 || ms === 2 || ms === 180 ? setImmediate(fn, ...args) : nativeTimeout(fn, ms, ...args);
  t.after(() => { globalThis.setTimeout = nativeTimeout; });
  const pins = new Map();
  const pm = model !== 'pro-f9' && getLierdaHardwareProfile(model);
  const board = pm ? makePmFixture(pm, pins) : makeHmFixture(hmBase, pins, { linked: true });
  testPlatform(t, 'MacIntel', pins);
  const { memory, external, app } = board;
  if (resize) {
    memory.writeUInt32LE(0x3bc000, pm.app.address + 16);
    memory.writeUInt32LE(0x28000, pm.app.address + 20);
  }
  const { appStart, fsStart } = pm ? { appStart: pm.app.address, fsStart: pm.app.fsStart } : board.layout;
  if (installed) {
    memory.fill(0xff, appStart, fsStart);
    memory.set(app, appStart);
    if (installed === 'dirty tail') memory[fsStart - 1] = 0;
    if (external && installed === 'same') external.set(board.resource);
  }
  const original = external ? Buffer.concat([memory, external]) : Buffer.from(memory);
  const flash = simulateHmFlash(memory, { external, uid });
  const port = streamPort({ flash, onReply });
  const session = await connectLierda(port, { recovery, macRecovery });
  t.after(() => session.close());
  const log = [];
  const progress = [];
  let saved;
  const input = pm ? (factory ? makePmFixture(decemberPmBase(), pins) : board).firmware
    : (factory ? makeHmFixture('1.7.0', pins, { linked: true }) : board).firmware();
  const write = (options = {}) => session.writeLierda(input, {
    boardConfirmed: factory, allowReinstall: factory,
    log: line => log.push(line),
    onProgress: (n, message) => progress.push([n, String(message)]),
    saveBackup(bytes) {
      assert.equal(flash.erased.length, 0);
      assert.ok(original.equals(bytes));
      saved = bytes;
      flash.markBackupSaved();
      return { location: 'test-backup.bin', name: 'test-backup.bin' };
    },
    ...options,
  });
  return { flash, port, session, write, log, progress, board, original, input, get saved() { return saved; } };
}

test('Windows keeps the existing Lite install and HM layout checks even with Mac options', async t => {
  const pins = new Map();
  const nav = testPlatform(t, 'Win32', pins);
  Object.defineProperty(nav, 'usb', { get: assert.fail });
  const atPort = { connected: false, get usbDisconnected() { assert.fail(); } };
  const loader = downloadPort();
  const serial = { getPorts: async () => [loader] };
  assert.equal(await selectLierdaDownloadPort(serial, { atPort, previousPorts: [] }), loader);
  const lite = getLierdaHardwareProfile('lite');
  assert.equal(getLierdaFlashPlan(lite, lite).mode, 'full');
  const target = makeHmFixture('1.7.0', pins, { linked: true });
  const resized = { fsStart: 0x5c0000, fsSize: 0x217000 };
  const pkg = target.firmware(resized, resized.fsStart - target.layout.appStart);
  const macPlan = await parseLierdaPackage(pkg.bytes, { ...pkg, mac: true });
  assert.throws(() => getLierdaFlashPlan(macPlan.profile, macPlan.profile), /板型/);
  await assert.rejects(parseLierdaPackage(pkg.bytes, pkg));
  const legacy = Buffer.from(target.memory);
  legacy.fill(0, target.layout.appStart + 4, target.layout.appStart + 16);
  const custom = Buffer.from(target.memory);
  custom.writeUInt32LE(resized.fsStart, target.layout.appStart + 16);
  custom.writeUInt32LE(resized.fsSize, target.layout.appStart + 20);
  for (const [memory, failure] of [
    [legacy, null], [custom, /布局/],
    [makeHmFixture('F9D_A', pins).memory, /AP/], [makeHmFixture('F9D_B', pins).memory, /AP/],
  ]) {
    const flash = simulateHmFlash(memory);
    const port = downloadPort(null, { flash });
    const session = await connectLierda(port, { mac: true, useMacUsb: true, macRecovery: { hasPending: assert.fail } });
    try {
      assert.ok(!session.lierdaMac);
      assert.ok(!port.reads.includes(0x891000));
      assert.ok(!port.reads.includes(0x801000));
      if (failure) {
        assert.match(session.lierdaCompatibilityIssue, failure);
        await assert.rejects(session.writeLierda(target.firmware(), {
          boardConfirmed: true, allowReinstall: true, saveBackup: assert.fail,
        }), failure);
      } else {
        assert.equal(session.lierdaModel, 'pro-f9');
        await assert.rejects(session.writeLierda({ ...pkg, mac: true }, {
          allowReinstall: true, saveBackup: assert.fail,
        }), /布局|分区|容量/);
      }
      assert.deepEqual(flash.erased, []);
      assert.deepEqual(flash.prepared, []);
    } finally {
      await session.close();
    }
  }
});

test('Mac HM validates linked pointers, filesystem limits and backup headers before an APP update', async t => {
  const run = await macSession(t);
  const { layout, memory, app, firmware } = run.board;
  const base = run.session.lierdaProfile;
  for (const [offset, value] of [[0, 0], [4, 0xac1150], [4, 0xd75001], [8, 0xac101a], [12, 0xac1018],
    [16, 0x575001], [20, 0x261000]]) {
    const changed = Buffer.from(app.subarray(0, 24));
    changed.writeUInt32LE(value, offset);
    assert.equal(matchLierdaDeviceLayout(base, changed, undefined, { mac: true }), undefined);
  }
  const split = { fsStart: 0x5c0000, fsSize: 0x217000 };
  const pkg = firmware(split, split.fsStart - layout.appStart);
  const { profile } = await parseLierdaPackage(pkg.bytes, { ...pkg, mac: true });
  const plan = getLierdaFlashPlan(base, profile, { mac: true });
  assert.equal(plan.appOnly, true);
  assert.deepEqual(plan.eraseRanges, [{ start: layout.appStart, end: 0x7d7000 }]);
  await assert.rejects(run.session.writeLierda(pkg, { saveBackup: assert.fail }), /清除用户数据/);
  memory[0x1020] ^= 1;
  await assert.rejects(run.write(), /启动头/);
  assert.deepEqual(run.flash.erased, []);
});

for (const installed of ['F9D_A', 'F9D_B']) {
  test('Mac HM accepts ' + installed + ' only as a source and requires both confirmations', async t => {
    const run = await macSession(t, { factory: true, hmBase: installed });
    const source = run.session.lierdaProfile;
    assert.equal(source?.modempkg, installed, run.session.lierdaCompatibilityIssue);
    assert.ok(run.port.reads.includes(0x891000));
    assert.ok(!run.port.reads.includes(0x8cd000));
    assert.throws(() => getLierdaFlashPlan(source, source, { mac: true }), /板型/);
    await assert.rejects(run.write({ boardConfirmed: false, saveBackup: assert.fail }), /确认实物/);
    await assert.rejects(run.write({ allowReinstall: false, saveBackup: assert.fail }), /清除用户数据/);
    assert.deepEqual(run.flash.erased, []);
  });
}

test('Mac HM verifies an identical APP and erased tail without erasing or writing', async t => {
  const run = await macSession(t, { installed: 'same' });
  assert.equal((await run.write()).unchanged, true);
  assert.ok(run.original.equals(run.saved));
  assert.deepEqual(run.flash.erased, []);
  assert.deepEqual(run.flash.prepared, []);
  assert.match(run.log.join(''), /未执行擦写/);
  await run.session.reset();
  assert.equal(run.port.commands.at(-1), 0xaa);
});

test('Mac HM rewrites a dirty APP tail, accepts split replies and verifies all 8 MiB', async t => {
  const run = await macSession(t, { installed: 'dirty tail', onReply(bytes, controller) {
    if (bytes[0] === 0x32 && bytes[2] === 0xcd) {
      controller.enqueue(new Uint8Array(0));
      controller.enqueue(bytes.subarray(0, 2));
      controller.enqueue(bytes.subarray(2));
    } else controller.enqueue(bytes);
  } });
  const { app, memory, layout: { appStart, fsStart } } = run.board;
  assert.notEqual((await run.write()).unchanged, true);
  assert.equal(run.flash.written.reduce((size, frame) => size + frame.length, 0), run.board.app.length);
  assert.equal(run.progress.filter(([, message]) => message === '写入 APP').length, 2);
  const expected = Buffer.from(run.original);
  expected.fill(0xff, appStart, fsStart);
  expected.set(app, appStart);
  assert.ok(expected.equals(memory));
  await run.session.reset();
});

function setPageHidden(t, hidden = true) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden } });
}

test('Mac HM checks tab visibility before erasing and reads a fresh backup on retry', async t => {
  const run = await macSession(t);
  setPageHidden(t);
  await assert.rejects(run.write(), /尚未擦除/);
  assert.deepEqual(run.flash.erased, []);
  assert.equal(run.session.canRetry, true);
  const first = run.saved;
  globalThis.document.hidden = false;
  await run.write();
  assert.notEqual(run.saved, first);
  assert.equal(run.flash.written.reduce((size, frame) => size + frame.length, 0), run.board.app.length);
});

for (const [command, next] of [[0x31, 0x32], [0x32, 0x31]]) {
  test('Mac stops on a separately queued reply before 0x' + next.toString(16), async t => {
    let injected = false;
    const run = await macSession(t, { onReply(bytes, sink, flash) {
      sink.enqueue(bytes);
      if (!injected && flash.writingData && bytes[0] === command) {
        injected = true;
        sink.enqueue(Buffer.alloc(0));
        sink.enqueue(Buffer.from('003304eb0104', 'hex'));
      }
    } });
    await assert.rejects(run.write(), /尚未发完.*00 33 04 eb 01 04/);
    assert.equal(run.port.commands.at(-1), command);
    assert.equal(run.flash.written.length, command === 0x31 ? 0 : 1);
    assert.equal(run.session.canRetry, false);
  });
}

test('Mac stops before DONE if the last DATA ACK carries extra bytes', async t => {
  const run = await macSession(t, { onReply(bytes, sink, flash) {
    const last = flash.writingData && bytes[0] === 0x32 && flash.written.length === Math.ceil(0x10000 / 48);
    sink.enqueue(last ? Buffer.concat([bytes, Buffer.from('003304eb0104', 'hex')]) : bytes);
  } });
  await assert.rejects(run.write(), /尚未发完.*00 33 04 eb 01 04/);
  assert.equal(run.port.commands.at(-1), 0x32);
  assert.equal(run.session.canRetry, false);
});

// Inject an extra reply alongside DATA_HEAD, before the next DATA write.
function earlyReply(id, reply) {
  return (bytes, sink, flash) => {
    const early = flash.writingData && flash.prepared.at(-1) === id && bytes[0] === 0x31;
    sink.enqueue(early ? Buffer.concat([bytes, reply]) : bytes);
  };
}

for (const [model, role, id, reply = '003304eb0104'] of [
  ['pro-f9', 'APP', 0x464c5849], ['pro-f9', 'APP premature ACK', 0x464c5849, '3201cd320000'],
  ['pro-f9', 'BL', 0x4f424d49], ['pro-f9', 'AP', 0x444b4249], ['pro-f9', 'CP', 0x43504249],
  ['lite', 'BL', 0x4f424d49], ['lite', 'APP', 0x464c5849],
  ['pro-pm', 'EXT', undefined], ['pro-pm', 'APP', 0x464c5849],
]) {
  test('Mac ' + model + ' stops before sending data on an early ' + role + ' reply', async t => {
    const factory = model !== 'pro-pm' && !role.startsWith('APP');
    const run = await macSession(t, { model, factory, onReply: earlyReply(id, Buffer.from(reply, 'hex')) });
    await assert.rejects(run.write(), /AGBOOT .*0x32.*尚未发完/);
    assert.match(run.log.join(''), /0\/60/);
    assert.ok(run.original.equals(run.saved));
    assert.equal(run.session.canRetry, false);
    assert.equal(run.port.readable, null);
    assert.equal(run.port.writable, null);
    const count = run.port.commands.length;
    await assert.rejects(run.session.reset());
    await assert.rejects(run.write());
    assert.equal(run.port.commands.length, count);
    assert.equal(run.port.commands.at(-1), 0x31);
    if (!factory && model !== 'lite') assert.deepEqual(run.flash.written, []);
    if (role === 'EXT') {
      assert.deepEqual(run.flash.erased, []);
      assert.ok(run.board.memory.equals(run.original.subarray(0, run.board.memory.length)));
    }
  });
}

test('Mac Lite updates only APP on a matching layout and preserves every other byte', async t => {
  const run = await macSession(t, { model: 'lite' });
  const { address, fsStart } = getLierdaHardwareProfile('lite').app;
  const expected = Buffer.from(run.original);
  expected.fill(0xff, address, fsStart);
  expected.set(run.board.app, address);
  await run.write();
  assert.deepEqual(run.flash.prepared, [0x464c5849]);
  assert.ok(run.board.memory.equals(expected));
  assert.ok(run.original.equals(run.saved));
  await run.session.reset();
});

test('Mac Lite does not rewrite a matching APP with an erased tail', async t => {
  const run = await macSession(t, { model: 'lite', installed: 'same' });
  assert.equal((await run.write()).unchanged, true);
  assert.deepEqual(run.flash.erased, []);
  assert.deepEqual(run.flash.written, []);
});

test('Mac Lite layout changes require consent and preserve the original base', async t => {
  const run = await macSession(t, { model: 'lite', resize: true });
  await assert.rejects(run.write(), /请先确认/);
  assert.deepEqual(run.flash.erased, []);
  await run.write({ allowReinstall: true });
  const { address, fsStart, fsSize } = getLierdaHardwareProfile('lite').app;
  const expected = Buffer.from(run.original);
  expected.fill(0xff, address, fsStart + fsSize);
  expected.set(run.board.app, address);
  assert.ok(run.board.memory.equals(expected));
  assert.deepEqual(run.flash.prepared, [0x464c5849]);
});

for (const [model, factory] of [['lite', false], ['lite', true], ['pro-f9', false], ['pro-f9', true]]) {
  test('Mac recovers ' + model + (factory ? ' BL' : ' APP') + ' only on the original NOR and backup', async t => {
    let record;
    const macRecovery = {
      async hasPending() { return Boolean(record); },
      async find(id) { return record?.identity === id ? record : null; },
      async save(next) { assert.ok(!record); record = next; },
      async load(entry) { assert.equal(entry, record); return { ...entry, bytes: run.saved }; },
      async clear(entry) { assert.equal(entry, record); record = undefined; },
    };
    const run = await macSession(t, { model, factory, macRecovery,
      onReply: earlyReply(factory ? 0x4f424d49 : 0x464c5849, Buffer.from('003304eb0104', 'hex')) });
    await assert.rejects(run.write(), /尚未发完/);
    assert.equal(record.scope, factory ? 'base' : 'app');
    assert.ok(run.original.equals(run.saved));
    const reconnect = async uid => {
      const flash = simulateHmFlash(run.board.memory, { uid });
      const session = await connectLierda(streamPort({ flash }), { macRecovery });
      t.after(() => session.close());
      return { session, flash };
    };
    const other = await reconnect(Buffer.alloc(8, 0x12));
    assert.equal(other.session.lierdaModel, null);
    assert.equal(other.session.lierdaRecoveryBackup, undefined);
    await assert.rejects(other.session.writeLierda(run.input));
    assert.deepEqual(other.flash.erased, []);
    await other.session.close();
    run.board.memory[0x2000] ^= 1;
    const changed = await reconnect(internalUid);
    assert.equal(changed.session.lierdaModel, null);
    assert.match(changed.session.lierdaCompatibilityIssue, /保留区/);
    await changed.session.close();
    run.board.memory[0x2000] ^= 1;
    const { session, flash } = await reconnect(internalUid);
    assert.equal(session.lierdaModel, model);
    assert.equal(session.lierdaRecoveryPackageSha, record.packageSha);
    assert.ok(run.original.equals(session.lierdaRecoveryBackup.bytes));
    const options = { saveBackup: assert.fail, allowReinstall: true, boardConfirmed: true,
      onRecoveredBackup(saved) { assert.ok(run.original.equals(saved.bytes)); flash.markBackupSaved(); } };
    const originalSha = record.packageSha;
    record.packageSha = 'f'.repeat(64);
    await assert.rejects(session.writeLierda(run.input, options), /上次中断/);
    assert.deepEqual(flash.erased, []);
    record.packageSha = originalSha;
    const profile = factory && model === 'lite' ? decemberPmBase() : getLierdaHardwareProfile(model);
    if (!factory) {
      // A partial APP must not exempt a changed file partition from the pre-write check.
      run.board.memory[profile.app.fsStart + 8] ^= 1;
      await assert.rejects(session.writeLierda(run.input, options), /保留区/);
      assert.deepEqual(flash.erased, []);
      run.board.memory[profile.app.fsStart + 8] ^= 1;
    }
    const pending = { ...record };
    const result = await session.writeLierda(run.input, options);
    assert.equal(result.verifiedImages.length, factory ? 4 : 1);
    assert.equal(record, undefined);
    await session.reset();
    await session.close();

    // Simulate a lost final reply or a failed journal removal after the APP booted.
    record = pending;
    run.board.memory[profile.app.fsStart + 8] ^= 1;
    const running = Buffer.from(run.board.memory);
    const complete = await reconnect(internalUid);
    const checked = await complete.session.writeLierda(run.input, {
      allowReinstall: true, boardConfirmed: true, saveBackup: assert.fail,
    });
    assert.equal(checked.unchanged, true);
    assert.deepEqual(complete.flash.erased, []);
    assert.deepEqual(complete.flash.written, []);
    assert.ok(run.board.memory.equals(running));
    assert.equal(record, undefined);
  });
}

for (const [reason, uid, message] of [
  ['missing NOR identity', Buffer.alloc(8), /唯一标识/],
  ['failed journal commit', internalUid, /storage failure/],
]) {
  test('Mac Lite refuses to erase on ' + reason, async t => {
    const macRecovery = { async hasPending() { return false; }, async save() { throw new Error('storage failure'); } };
    const run = await macSession(t, { model: 'lite', uid, macRecovery });
    await assert.rejects(run.write(), message);
    assert.deepEqual(run.flash.erased, []);
    assert.ok(run.board.memory.equals(run.original));
    await assert.rejects(run.session.reset());
  });
}

test('Mac Lite uses short acknowledged frames for BL through APP, including headers, tails and index wraps', async t => {
  const run = await macSession(t, { model: 'lite', factory: true });
  await run.write();
  assert.deepEqual(run.flash.prepared, [0x4f424d49, 0x444b4249, 0x43504249, 0x464c5849]);
  const frames = run.port.dataFrames.slice(2); // Exclude the two DLBOOT frames.
  assert.deepEqual(frames.slice(0, 7).map(frame => frame.length), [60, 60, 60, 60, 60, 44, 60]);
  assert.deepEqual(frames.slice(6 + 254, 6 + 258).map(frame => frame[1]), [254, 255, 0, 1]);
  assert.equal(frames.at(-1).length, 12 + (run.board.app.length % 0x10000) % 48);
  await run.session.reset();
});

test('Mac Lite refuses an oversized DATA_HEAD before sending BL data', async t => {
  const run = await macSession(t, { model: 'lite', factory: true, onReply(bytes, sink, flash) {
    if (flash.writingData && bytes[0] === 0x31) {
      assert.equal(bytes.readUInt32LE(6), 48);
      bytes.writeUInt32LE(16384, 6);
      bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
    }
    sink.enqueue(bytes);
  } });
  await assert.rejects(run.write(), /BL .*DATA_HEAD .*16384/);
  assert.deepEqual(run.flash.written, []);
  assert.equal(run.port.commands.at(-1), 0x31);
  assert.equal(run.session.canRetry, false);
});

test('Mac Lite stops after one BL frame if its ACK is lost, without retries or reset', async t => {
  const run = await macSession(t, { model: 'lite', factory: true, onReply(bytes, sink, flash) {
    if (!flash.writingData || bytes[0] !== 0x32) sink.enqueue(bytes);
  } });
  await assert.rejects(run.write(), /BL .*0x00000000.*0x32.*0\/6/);
  assert.deepEqual(run.flash.written, [{ start: 0x3000, length: 48 }]);
  assert.ok(run.original.equals(run.saved));
  assert.equal(run.session.canRetry, false);
  await assert.rejects(run.session.reset());
  assert.equal(run.port.commands.at(-1), 0x32);
});

test('Mac PM Pro skips only when the APP, erased tail and entire SPI1 resource match', async t => {
  const run = await macSession(t, { model: 'pro-pm', installed: 'same' });
  assert.equal((await run.write()).unchanged, true);
  assert.ok(run.original.equals(run.saved));
  assert.deepEqual(run.flash.erased, []);
  assert.deepEqual(run.flash.externalWritten, []);
  await run.session.reset();
});

test('Mac PM Pro writes and verifies changed SPI1 resources even with an identical APP', async t => {
  const run = await macSession(t, { model: 'pro-pm', installed: 'different SPI1' });
  assert.notEqual((await run.write()).unchanged, true);
  assert.equal(run.flash.externalWritten.length, 64 * Math.ceil(0x10000 / 48));
  assert.ok(run.board.resource.equals(run.board.external));
  await run.session.reset();
});

test('Mac PM Pro refuses a hidden page before creating a journal or touching SPI1', async t => {
  const recovery = { hasPending: () => false, find: () => null, replace: () => assert.fail('unexpected journal') };
  const run = await macSession(t, { model: 'pro-pm', recovery });
  setPageHidden(t);
  await assert.rejects(run.write(), /尚未擦除/);
  assert.deepEqual(run.flash.externalWritten, []);
  assert.deepEqual(run.flash.erased, []);
  assert.ok(run.original.equals(run.saved));
  assert.equal(run.session.canRetry, true);
});

test('Mac PM Pro keeps internal Flash intact when the page is hidden during SPI1 transfer', async t => {
  setPageHidden(t, false);
  const run = await macSession(t, { model: 'pro-pm', onReply(bytes, sink, flash) {
    if (flash.writingData && bytes[0] === 0x32) globalThis.document.hidden = true;
    sink.enqueue(bytes);
  } });
  await assert.rejects(run.write(), /尚未擦除内部 Flash/);
  assert.ok(run.board.resource.equals(run.board.external));
  assert.deepEqual(run.flash.erased, []);
  assert.ok(run.board.memory.equals(run.original.subarray(0, run.board.memory.length)));
  assert.equal(run.session.canRetry, false);
  await assert.rejects(run.session.reset());
});

test('Mac HM still rejects an invalid AGBOOT header after the last part', async t => {
  const run = await macSession(t, { onReply(bytes, controller, flash) {
    const app = flash.writingData && bytes[0] === 0x32;
    controller.enqueue(app ? Buffer.from('4ff0ff300104', 'hex') : bytes);
  } });
  await assert.rejects(run.write(), /回包头与请求不匹配.*4f f0 ff 30 01 04/);
  assert.equal(run.flash.written.length, 1);
  assert.equal(run.port.commands.at(-1), 0x32);
  assert.equal(run.session.canRetry, false);
  assert.ok(run.original.equals(run.saved));
});

test('Mac HM reports a CRC-checked error body without accepting a mismatched header', async t => {
  const payload = Buffer.from('003304eb01040102030400000000', 'hex');
  payload.writeUInt32LE(crc32(payload.subarray(0, 10)), 10);
  const run = await macSession(t, { onReply: earlyReply(0x464c5849, payload) });
  await assert.rejects(run.write(), /00 33 04 eb 01 04.*诊断数据 01 02 03 04/);
  assert.equal(run.session.canRetry, false);
  assert.equal(run.port.commands.at(-1), 0x31);
});

test('Mac HM never accepts an ACK with a bad checksum or resets after a failed flash', async t => {
  const run = await macSession(t, { onReply(bytes, controller, flash) {
    if (flash.writingData && bytes[0] === 0x32) bytes[bytes.length - 1] ^= 1;
    controller.enqueue(bytes);
  } });
  await assert.rejects(run.write(), /AGBOOT .*0x32.*CRC32/);
  assert.equal(run.flash.written.length, 1);
  assert.equal(run.session.canRetry, false);
  assert.equal(run.port.commands.at(-1), 0x32);
  await assert.rejects(run.session.reset());
});
