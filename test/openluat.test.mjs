import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import seed from '../boards.json' with { type: 'json' };
import { loadBoardCatalog, publishedCatalog } from '../src/catalog.mjs';
import { binpkg, release, withPackage } from './fixtures/openluat-package.mjs';
import { airPort, airUsb } from './fixtures/openluat.mjs';
import { connectBoard } from '../src/openluat/session.mjs';
import { identifyFlash, loadAgentBytes, loadReleases, selectParts, validateLocal, verifyFlash } from '../src/openluat/firmware.mjs';
import { checkRuntime, choosePort, downloadRate, findPair, findRuntime, initialPorts, macHost, runtimePorts, runtimeStatus, switchSerial, waitForLoader } from '../src/openluat/transport.mjs';
import { saveBackup } from '../src/openluat/backup.mjs';
import { canDirectUsb, checkMacUsb, switchMacUsb } from '../src/openluat/mac-usb.mjs';

const folder = new URL('../public/openluat/', import.meta.url);
const localPackage = binpkg && new File([binpkg], 'airbase.binpkg');
const agent = await readFile(new URL('ec718m-usb.bin', folder));
const initial = new Uint8Array(0x800000).fill(0xa5);
for (let p = 472; p < (binpkg?.length ?? 0);) {
  const len = binpkg.readUInt32LE(p + 76);
  initial.set(binpkg.subarray(p + 364, p + 364 + len), binpkg.readUInt32LE(p + 64) - 0x800000);
  p += 364 + len;
}

function localAssets(t, corrupt = '') {
  const doc = globalThis.document;
  globalThis.document = { baseURI: 'https://fixture.invalid/web-flasher/' };
  t.after(() => {
    if (doc === undefined) delete globalThis.document;
    else globalThis.document = doc;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.origin, 'https://fixture.invalid');
    assert.equal(url.pathname, '/web-flasher/openluat/ec718m-usb.bin');
    const file = Buffer.from(agent);
    if (corrupt && url.pathname.endsWith(corrupt)) file[file.length - 1] ^= 1;
    return new Response(file);
  });
}


function serveCatalog(t, catalog) {
  const doc = globalThis.document;
  globalThis.document = { baseURI: 'https://fixture.invalid/web-flasher/' };
  t.after(() => {
    if (doc === undefined) delete globalThis.document;
    else globalThis.document = doc;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/boards-source.json')) return Response.json({ boards_url: './board-catalog/boards.json' });
    assert.equal(url.pathname, '/web-flasher/board-catalog/boards.json');
    return Response.json(catalog);
  });
}

test('OpenLuat keeps application firmware out of the site and requires an approved published release', async t => {
  assert.deepEqual((await readdir(folder)).sort(), ['LICENSE-luatos-cli.txt', 'ec718m-usb.bin', 'firmware-NOTICE.txt']);
  const catalog = structuredClone(seed);
  const air = catalog.boards.find(row => row.slug === 'openluat-air780ehv');
  assert.deepEqual(air.releases, []);
  serveCatalog(t, catalog);
  assert.deepEqual(await loadReleases(), []);
  for (const change of [{ status: 'offline' }, { status: 'draft' }, { version: '9.9.9' },
    { sha256: '0'.repeat(64) }, { byte_length: release.byte_length + 1 },
    { bin_url: './firmware/v0.1.0_lierda-ec718hm-pro.binpkg' }]) {
    air.releases = [{ ...release, ...change }];
    assert.deepEqual(await loadReleases(), []);
  }
  air.releases = [release];
  catalog.boards[0].releases = null;
  const [candidate] = await loadReleases();
  assert.equal(candidate.filename, 'v0.1.0-openluat-air780ehv.binpkg');
  assert.equal(candidate.prerelease, true);
  air.flash_bytes = 0x400000;
  await assert.rejects(loadReleases(), /Flash/);
});

test('Missing or malformed Air780EHV rows cannot change other platforms, versions or recommendations', async t => {
  const catalog = structuredClone(seed);
  const air = catalog.boards.find(row => row.slug === 'openluat-air780ehv');
  const config = new URL('https://fixture.invalid/web-flasher/boards-source.json');
  const expected = publishedCatalog({
    boards: catalog.boards.filter(row => row !== air),
    platforms: catalog.platforms.filter(row => row.platform !== 'openluat'),
  }, new URL('board-catalog/boards.json', config));
  serveCatalog(t, catalog);
  for (const releases of [[], [release], [null], [release, release], null]) {
    air.releases = releases;
    assert.deepEqual(await loadBoardCatalog(config), expected);
  }
  catalog.boards = catalog.boards.filter(row => row !== air);
  catalog.platforms = catalog.platforms.filter(row => row.platform !== 'openluat');
  assert.deepEqual(await loadBoardCatalog(config), expected);
  assert.deepEqual(await loadReleases(), []);
});

function options(overrides) {
  return { signal: new AbortController().signal, mac: false, log() {}, progress() {}, ...overrides };
}

test('OpenLuat filters USB ports, fails on ambiguous or stale choices and isolates Mac pacing', async () => {
  const download = airPort(initial);
  const runtime = { getInfo: () => ({ usbVendorId: 0x19d1, usbProductId: 1 }) };
  const lierda = { getInfo: () => ({ usbVendorId: 0x3505, usbProductId: 3 }) };
  const serial = (port, ports = [port]) => ({ requestPort: async () => port, getPorts: async () => ports });
  assert.equal(await choosePort(true, serial(download)), download);
  assert.equal(await choosePort(false, serial(runtime)), runtime);
  await assert.rejects(choosePort(false, serial(lierda)), /不匹配/);
  await assert.rejects(choosePort(true, serial(runtime)), /不匹配/);
  await assert.rejects(choosePort(true, serial(download, [])), /不明确/);
  await assert.rejects(choosePort(true, serial(download, [download, airPort(initial)])), /不明确/);
  await assert.rejects(choosePort(true, serial(download, [download, runtime])), /不明确/);
  await assert.rejects(choosePort(false, serial(runtime, Array(4).fill(runtime))), /不明确/);
  assert.equal(macHost({ platform: 'MacIntel' }), true);
  assert.equal(macHost({ platform: 'Win32', userAgentData: { platform: 'macOS' } }), false);
  assert.equal(macHost({ platform: 'MacIntel', userAgentData: { platform: 'Windows' } }), false);
});

test('OpenLuat runtime requires both ABIs, a consistent version and idle telemetry', () => {
  const signed = 0xd4efc6c4 | 0;
  const text = '[XT] base.abi ' + signed + '\n[XT] app.abi ' + (signed >>> 0) +
    '\n[XT] app.0.8.7 0\n[XT] live.ui.page 0\n[XT] live.call.state 0\n' +
    '[XT] live.ai.active 0\n[XT] live.feature.owner 0\n';
  assert.deepEqual(runtimeStatus(text), { version: '0.8.7', idle: true });
  assert.equal(runtimeStatus(text.replace('base.abi', 'missing')), null);
  for (const key of ['feature.owner', 'ai.active', 'call.state', 'ui.page']) {
    assert.equal(runtimeStatus(text.replace(key + ' 0', key + ' 1')).idle, false);
  }
  assert.throws(() => runtimeStatus(text.replace(String(signed), '77')), /ABI/);
  assert.throws(() => runtimeStatus(text + '[XT] app.0.1.0 0\n'), /不稳定/);
});

test('OpenLuat waits for fresh activity flags after a busy report or a page change', () => {
  const busy = idleText.replace('feature.owner 0', 'feature.owner 1');
  const partial = busy + '[XT] live.feature.owner 0\n[XT] live.call.state 0\n';
  assert.equal(runtimeStatus(partial).idle, false);
  assert.equal(runtimeStatus(partial + '[XT] live.ai.active 1\n').idle, false);
  assert.equal(runtimeStatus(partial + '[XT] live.ai.active 0\n').idle, true);
  assert.equal(runtimeStatus(idleText + '[XT] live.ui.page 0\n').idle, true);
  assert.equal(runtimeStatus(idleText + '[XT] live.ui.page 4\n[XT] live.ui.page 0\n').idle, false);
});

test('OpenLuat does not combine the tail of an earlier MI_06 report with a new owner', () => {
  const page = idleText.slice(0, idleText.indexOf('[XT] live.call.state'));
  const tail = '[XT] live.call.state 0\n[XT] live.ai.active 0\n';
  for (const start of [tail, page + tail]) {
    const next = start + page + '[XT] live.feature.owner 0\n';
    assert.equal(runtimeStatus(next).idle, false);
    assert.equal(runtimeStatus(next + '[XT] live.call.state 1\n[XT] live.ai.active 0\n').idle, false);
    assert.equal(runtimeStatus(next + '[XT] live.call.state 0\n[XT] live.ai.active 1\n').idle, false);
    assert.equal(runtimeStatus(next + tail).idle, true);
  }
});

withPackage('OpenLuat verifies the exact shipped agent, distribution, slot boundaries and local application', async t => {
  localAssets(t);
  assert.equal((await loadAgentBytes(options().signal)).length, 50788);
  const parts = await selectParts(localPackage, 'install');
  assert.deepEqual(parts.map(p => [p.role, p.start, p.end, p.address]), [
    ['BL', 0x3000, 0x20000, 0], ['AP', 0x91000, 0x350000, 0x91000],
    ['CP', 0x2d000, 0x91000, 0x2d000], ['APP', 0x350000, 0x4d9000, 0xb50000],
  ]);
  assert.equal((await identifyFlash(initial)).mode, 'update');
  for (const offset of [0x3100, 0x30000, 0x91000, 0x350014, 0x4d8fff]) {
    const bad = initial.slice();
    bad[offset] ^= 1;
    await assert.rejects(identifyFlash(bad), /兼容清单|禁止整包/);
  }
  await assert.rejects(identifyFlash(initial.slice(0, 0x400000)), /8 MiB/);
});

test('OpenLuat rejects a tampered USB AgentBoot before opening any device', async t => {
  localAssets(t, '.bin');
  let opened = false;
  await assert.rejects(connectBoard({ open: () => { opened = true; } }, options()), /SHA-256/);
  assert.equal(opened, false);
});

test('OpenLuat rejects wrong ROM, capacity, block size or CRC before burn', async t => {
  localAssets(t);
  for (const [fault, error] of [['rom', /ROM/], ['small', /容量|8 MiB/], ['oversize', /分块/], ['crc', /CRC32/]]) {
    const port = airPort(initial, { [fault]: true });
    await assert.rejects(connectBoard(port, options()), error);
    assert.equal(port.trace.prepared, undefined);
    assert.equal(port.readable, null);
  }
});

test('OpenLuat rejects foreign bootloaders before reading user data', async t => {
  localAssets(t);
  const foreign = airPort(initial);
  foreign.flash[0x3100] ^= 1;
  await assert.rejects(connectBoard(foreign, options()), /启动程序不在/);
  assert.equal(foreign.trace.reads, 1);
  assert.equal(foreign.trace.prepared, undefined);
  assert.equal(foreign.readable, null);
});

withPackage('OpenLuat releases a cancelled read without programming', async t => {
  localAssets(t);
  const port = airPort(initial);
  const controller = new AbortController();
  await assert.rejects(connectBoard(port, options({
    signal: controller.signal, progress: () => controller.abort(),
  })), /aborted/i);
  assert.equal(port.trace.prepared, undefined);
  assert.equal(port.trace.resets, 0);
  assert.equal(port.readable, null);
});

withPackage('OpenLuat refuses to continue after disconnecting a ready device', async t => {
  localAssets(t);
  const port = airPort(initial);
  let lost = false;
  const session = await connectBoard(port, options({ onDisconnect: () => { lost = true; } }));
  port.connected = false;
  port.dispatchEvent(new Event('disconnect'));
  assert.ok(lost);
  await assert.rejects(session.flash({ file: localPackage }), /重新连接/);
  assert.equal(port.trace.prepared, undefined);
  assert.equal(port.trace.resets, 0);
});

withPackage('OpenLuat first installation verifies all four images and the reserved ranges', async t => {
  localAssets(t);
  const parts = await selectParts(localPackage, 'install');
  const before = initial.slice();
  for (const part of parts) before.fill(0x00, part.start, part.end);
  const after = initial.slice();
  after[32] ^= 1; // Boot metadata can be regenerated by the agent on a full installation.
  verifyFlash(before, after, parts, 'install');
  for (const pos of [0x3000, 0x1ffff, 0x20000, 0x2cfff, 0x2d000, 0x91000, 0x350000, 0x4d9000, 0x7fffff]) {
    after[pos] ^= 1;
    assert.throws(() => verifyFlash(before, after, parts, 'install'), /回读/);
    after[pos] ^= 1;
  }
  assert.throws(() => verifyFlash(initial, after, parts, 'update'), /保留分区/);
});

withPackage('OpenLuat reads, backs up and verifies all 8 MiB, updating only APP with fragmented replies', async t => {
  localAssets(t);
  const port = airPort(initial, { fragment: true, noStatus: true });
  const session = await connectBoard(port, options({ running: '0.1.0' }));
  assert.equal(session.mode, 'update');
  assert.deepEqual(new Uint8Array(await session.backup().arrayBuffer()), initial);
  assert.equal(await session.flash({ file: localPackage }), true);
  await assert.rejects(session.flash({ file: localPackage }), /重新连接/);
  assert.deepEqual(port.trace.writes, [[0x350000, 1609728]]);
  assert.equal(port.trace.resets, 1);
  assert.equal(port.trace.maxWrite, 65548);
  assert.equal(port.readable, null);
  assert.deepEqual(port.flash, initial);
});

withPackage('OpenLuat Mac keeps AgentBoot frames within one USB write and stops on a bad ACK', async t => {
  localAssets(t);
  const port = airPort(initial, { badAck: true });
  const session = await connectBoard(port, options({ mac: true }));
  await assert.rejects(session.flash({ file: localPackage }), /AGBOOT 0x32.*回包头/);
  assert.equal(port.trace.maxWrite, 64);
  assert.equal(port.trace.prepared, 1);
  assert.deepEqual(port.trace.writes, []);
  assert.equal(port.trace.resets, 0);
  assert.equal(port.writable, null);
});

withPackage('OpenLuat refuses a different installed version and never reboots on write or verify failure', async t => {
  localAssets(t);
  const wrong = airPort(initial);
  await assert.rejects(connectBoard(wrong, options({ running: '0.8.7' })), /版本与下载口/);
  assert.equal(wrong.trace.prepared, undefined);
  for (const [fault, expected] of [['drop', /已断开/], ['mismatch', /回读失败/],
    ['status', /写入状态/], ['protected', /保留分区/]]) {
    const port = airPort(initial, { [fault]: true });
    const session = await connectBoard(port, options());
    await assert.rejects(session.flash({ file: localPackage }), expected);
    await assert.rejects(session.flash({ file: localPackage }), /重新连接/);
    assert.equal(port.trace.resets, 0);
    assert.equal(port.trace.prepared, 1);
    assert.equal(port.writable, null);
  }
});

withPackage('OpenLuat rejects malformed rates and negotiates an explicit rate in the ROM header', async t => {
  for (const invalid of [0, 1, 101, 3276800, -9600, null, '0x8000', '1e5', '115200 ', '', Infinity, NaN]) {
    assert.equal(downloadRate(invalid), null);
  }
  assert.equal(downloadRate('3276700'), 3276700);
  assert.equal(downloadRate('100'), 100);
  localAssets(t);
  const port = airPort(initial, { baudRate: 115200 });
  await assert.rejects(connectBoard(port, options({ baudRate: 999 })), /波特率/);
  assert.equal(port.trace.romFrames, 0);
  const device = await connectBoard(port, options({ baudRate: 115200 }));
  assert.deepEqual(device.ranges, [{ role: 'APP', start: 0x350000, end: 0x4d9000 }]);
  await device.disconnect();
  assert.equal(port.trace.resets, 1);
  assert.equal(port.trace.prepared, undefined);
});

withPackage('OpenLuat accepts only the original distribution or its verified APP, and can stay in boot', async t => {
  localAssets(t);
  const parts = await selectParts(localPackage, 'install');
  await assert.rejects(selectParts(null, 'unknown'), /范围/);
  const img = new File([parts[3].data], 'app.IMG');
  const pkg = new File([binpkg], 'local.binpkg');
  assert.equal((await selectParts(pkg, 'install')).length, 4);
  assert.deepEqual((await selectParts(pkg, 'update')).map(p => p.role), ['APP']);
  await assert.rejects(selectParts(img, 'install'), /完整固件/);
  await assert.rejects(validateLocal(new File([binpkg], 'wrong.bin')), /原版/);
  await assert.rejects(validateLocal(new File([new Uint8Array(2376319)], 'other.soc')), /不一致/);
  const port = airPort(initial);
  const device = await connectBoard(port, options());
  assert.equal(await device.flash({ file: img, restartAfter: false }), false);
  assert.equal(port.trace.resets, 0);
  assert.deepEqual(port.trace.writes, [[0x350000, 0x189000]]);
  assert.equal(port.readable, null);
  assert.deepEqual(port.flash, initial);
});

withPackage('OpenLuat rechecks local firmware at write time before a single flash command', async t => {
  localAssets(t);
  const port = airPort(initial);
  const device = await connectBoard(port, options());
  const bad = Buffer.from(binpkg);
  bad[bad.length - 1] ^= 1;
  await assert.rejects(device.flash({ file: new File([bad], 'modified.binpkg') }), /不一致/);
  assert.equal(port.trace.prepared, undefined);
  assert.equal(port.trace.resets, 0);
  assert.equal(port.readable, null);
});

test('OpenLuat backup must round-trip all 8 MiB in a separate directory', async () => {
  const blob = new Blob([initial]);
  let written;
  const file = {
    async createWritable() { return { async write(value) { written = value; }, async close() {} }; },
    async getFile() { return written; },
  };
  const directory = {
    async getFileHandle(key) { assert.match(key, /^air780ehv-before-.*\.bin$/); return file; },
    async getDirectoryHandle(key) { assert.equal(key, 'openluat-air780ehv'); return this; },
  };
  const storage = { async getDirectory() { return directory; } };
  assert.match((await saveBackup(blob, storage)).hash, /^[0-9a-f]{64}$/);
  await assert.rejects(saveBackup(blob, {}), /无法保存/);
  await assert.rejects(saveBackup(blob.slice(1), storage), /无法保存/);
  file.getFile = async () => new Blob([new Uint8Array(initial.length)]);
  await assert.rejects(saveBackup(blob, storage), /回读不一致/);
});

const idleText = '[XT] base.abi ' + (0xd4efc6c4 | 0) + '\n[XT] app.abi ' + (0xd4efc6c4 >>> 0) +
  '\n[XT] app.0.1.0 0\n[XT] live.ui.page 0\n[XT] live.call.state 0\n' +
  '[XT] live.ai.active 0\n[XT] live.feature.owner 0\n';

function runtimeInterface(text = '', reply) {
  let input;
  return {
    getInfo: () => ({ usbVendorId: 0x19d1, usbProductId: 1 }),
    writes: [],
    async open() {
      assert.ok(!this.readable);
      this.readable = new ReadableStream({ start(controller) {
        input = controller;
        if (text) input.enqueue(new TextEncoder().encode(text));
      } });
      this.writable = new WritableStream({ write: bytes => {
        this.writes.push([...bytes]);
        if (bytes.join() === '126,0,0,126' && reply) {
          for (const part of reply()) input.enqueue(part);
        }
      } });
    },
    async setSignals() {},
    async close() { this.readable = this.writable = null; },
  };
}

function controlReply(model = 'Air780EHV_A11') {
  // Split in the middle of an escaped timestamp and the model string.
  const frame = [0x7e, 1, 0x7d, 0x5e, 0x7d, 0x5d, 0, 0, 0, 0, 0, 0x4c, 0x6a, 0xd2, 8,
    ...Buffer.from('+HW: %s\0'), 13, 0, 0, 0, ...Buffer.from(model), 0, 0, 0, 0x7e];
  return [frame.slice(0, 3), frame.slice(3, 30), frame.slice(30)].map(part => new Uint8Array(part));
}

test('OpenLuat finds paired interfaces by idle telemetry and framed hardware reply, not port order', async () => {
  const { signal } = options();
  const user = runtimeInterface(idleText);
  const control = runtimeInterface('\x7e', controlReply);
  const other = runtimeInterface('\0binary log');
  const unrelated = { getInfo: () => ({ usbVendorId: 0x3505, usbProductId: 3 }) };
  const serial = { getPorts: async () => [other, unrelated, control, user] };
  const info = await findRuntime(await runtimePorts(serial), signal);
  assert.equal(info.port, user);
  assert.equal(info.control, control);
  assert.equal(info.version, '0.1.0');
  assert.ok([user, control, other].every(port => !port.readable && !port.writes.length));
  await switchSerial({ ...info, time: performance.now() }, control, signal, serial);
  assert.deepEqual(control.writes, [[126, 0, 0, 126], [...Buffer.from('AT+ECRST=delay,799\r\n')], [126, 0, 2, 126]]);
  assert.deepEqual([...other.writes, ...user.writes], []);
});

test('OpenLuat refreshes late grants and confirms the same user before using a newly visible MI_02', async () => {
  const { signal } = options();
  const user = runtimeInterface(idleText);
  const control = runtimeInterface('\x7e', controlReply);
  const snapshots = [[], [user], [control, user]];
  const serial = { getPorts: async () => snapshots.shift() };
  const info = await findPair(await initialPorts(signal, serial), signal, serial);
  assert.equal(info.port, user);
  assert.equal(info.control, control);
  assert.deepEqual(control.writes, []);
  const single = await findPair([user], signal, { getPorts: async () => [user] });
  assert.equal(single.ports.length, 1);
  assert.equal(single.control, undefined);
  await assert.rejects(findPair([user], signal, { getPorts: async () => [runtimeInterface(idleText), control] }), /变化/);
  await assert.rejects(findPair([user], signal, { getPorts: async () => [user, runtimeInterface(idleText), control] }), /多个/);
  assert.deepEqual([...user.writes, ...control.writes], []);
});

test('OpenLuat does not guess between ports or reset on a stale or wrong model response', async () => {
  const { signal } = options();
  const user = runtimeInterface(idleText);
  await assert.rejects(findRuntime([user, runtimeInterface(idleText)], signal), /多个/);
  const ambiguous = await findRuntime([user, runtimeInterface(), runtimeInterface()], signal);
  assert.equal(ambiguous.control, null);
  const wrong = runtimeInterface('', () => controlReply('Air780EHV_A12'));
  const info = { port: user, time: performance.now() };
  const serial = { getPorts: async () => [wrong, user] };
  await assert.rejects(switchSerial(info, user, signal, serial), /重复/);
  await assert.rejects(switchSerial({ ...info, time: info.time - 61000 }, wrong, signal, serial), /超时/);
  assert.deepEqual(wrong.writes, []);
  await assert.rejects(switchSerial(info, wrong, signal, serial), /型号/);
  assert.deepEqual(wrong.writes, [[126, 0, 0, 126]]);
  const changed = runtimeInterface('', () => {
    user.connected = false;
    return controlReply();
  });
  await assert.rejects(switchSerial(info, changed, signal, { getPorts: async () => [changed, user] }), /变化/);
  assert.deepEqual(changed.writes, [[126, 0, 0, 126]]);
  assert.equal(changed.readable, null);
});

test('OpenLuat only follows a unique stable loader after the runtime disappears and respects cancellation', async () => {
  const { signal } = options();
  const user = runtimeInterface();
  const loader = { getInfo: () => ({ usbVendorId: 0x17d1, usbProductId: 1 }) };
  const snapshots = [[user, loader], [], [loader], [loader]];
  assert.equal(await waitForLoader(signal, { getPorts: async () => snapshots.shift() }), loader);
  assert.equal(snapshots.length, 0);
  await assert.rejects(runtimePorts({ getPorts: async () => [loader, user] }), /下载口/);
  await assert.rejects(waitForLoader(signal, { getPorts: async () => [loader, { ...loader }] }), /多个/);
  const abort = new AbortController();
  await assert.rejects(waitForLoader(abort.signal, { getPorts: async () => {
    abort.abort();
    return [loader];
  } }), { name: 'AbortError' });
  const cancelRead = new AbortController();
  const silent = runtimeInterface();
  const checking = findRuntime([silent, user], cancelRead.signal);
  setImmediate(() => cancelRead.abort());
  await assert.rejects(checking, { name: 'AbortError' });
  assert.ok([silent, user].every(p => !p.readable && !p.writes.length));
});

test('OpenLuat keeps looking past eight seconds and retires the unused chooser after a late grant', async t => {
  const loader = { getInfo: () => ({ usbVendorId: 0x17d1, usbProductId: 1 }) };
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let choose;
  let polls = 0;
  const serial = {
    async getPorts() {
      polls++;
      now += 3200;
      return polls < 3 ? [] : [loader];
    },
    requestPort() { assert.fail('unexpected chooser'); },
  };
  const found = await waitForLoader(options().signal, serial, handler => { choose = handler; });
  assert.equal(found, loader);
  assert.equal(polls, 4);
  choose();
});

test('OpenLuat stops following a returned runtime and never takes a later unrelated loader', async () => {
  const unrelated = { getInfo: () => ({ usbVendorId: 0x17d1, usbProductId: 1 }) };
  const snapshots = [[], [runtimeInterface()], [unrelated]];
  await assert.rejects(waitForLoader(options().signal, { getPorts: async () => snapshots.shift() }), /重新出现/);
  assert.equal(snapshots.length, 1);
});

test('OpenLuat accepts one manual permission during polling and ignores stale callbacks', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const loader = { getInfo: () => ({ usbVendorId: 0x17d1, usbProductId: 1 }) };
  let requests = 0;
  const serial = {
    async getPorts() {
      now += 1400;
      return requests ? [loader] : [];
    },
    async requestPort() { requests++; return loader; },
  };
  const picked = await waitForLoader(options().signal, serial, choose => {
    choose();
    choose();
  });
  assert.equal(picked, loader);
  assert.equal(requests, 1);
  const cancel = new AbortController();
  requests = 0;
  await assert.rejects(waitForLoader(cancel.signal, serial, choose => {
    cancel.abort();
    choose();
  }), { name: 'AbortError' });
  assert.equal(requests, 0);
});

test('OpenLuat Mac direct USB checks the user interface before sending on the log interface only', async () => {
  const usb = airUsb(idleText);
  const nav = { platform: 'MacIntel', serial: { getPorts: async () => [] }, usb };
  assert.equal(canDirectUsb(nav), true);
  assert.equal(canDirectUsb({ platform: 'Win32', serial: {}, get usb() { throw Error('not on Windows'); } }), false);
  assert.equal(await switchMacUsb(options().signal, nav), '0.1.0');
  assert.deepEqual(usb.events, ['open', 6, 7, 'close', 'open', 2, 3, 'close']);
  assert.deepEqual(usb.commands, [[126, 0, 0, 126], [...new TextEncoder().encode('AT+ECRST=delay,799\r\n')], [126, 0, 2, 126]]);
});

test('OpenLuat Mac USB does not reset a wrong model or a board replaced during identification', async () => {
  for (const fault of ['model', 'changed']) {
    const usb = airUsb(idleText, fault);
    const nav = { platform: 'MacIntel', serial: { getPorts: async () => [] }, usb };
    if (fault === 'changed') usb.getDevices = async () => usb.commands.length ? [] : [usb.device];
    await assert.rejects(switchMacUsb(options().signal, nav), fault === 'model' ? /型号应答/ : /只连接/);
    assert.deepEqual(usb.commands, [[126, 0, 0, 126]]);
    assert.equal(usb.device.opened, false);
  }
});

test('OpenLuat Mac startup check only reads MI_06 and never asks the device to reboot', async () => {
  const usb = airUsb(idleText);
  const nav = { platform: 'MacIntel', serial: { getPorts: async () => [] }, usb };
  assert.equal(await checkMacUsb(options().signal, nav), '0.1.0');
  assert.deepEqual(usb.events, ['open', 6, 7, 'close']);
  assert.deepEqual(usb.commands, []);
});

test('OpenLuat Mac rejects duplicate USB devices, invalid CDC interfaces, busy drivers and short writes', async () => {
  for (const [fault, error] of [['multiple', /只连接/], ['descriptor', /运行口/], ['claimed', /busy/], ['short', /发送失败/]]) {
    const usb = airUsb(idleText, fault);
    await assert.rejects(switchMacUsb(options().signal, { platform: 'MacIntel', serial: { getPorts: async () => [] }, usb }), error);
    assert.equal(usb.device.opened, false);
    assert.equal(usb.commands.length, fault === 'short' ? 1 : 0);
  }
  const usb = airUsb(idleText.replace('0.1.0', '9.9.9'));
  await assert.rejects(switchMacUsb(options().signal, { platform: 'MacIntel', serial: { getPorts: async () => [] }, usb }), /可更新版本/);
  assert.deepEqual(usb.commands, []);
});

test('OpenLuat accepts the next idle report when the first startup sample is late', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  let closed = false;
  const port = {
    getInfo: () => ({ usbVendorId: 0x19d1, usbProductId: 1 }),
    async open() {
      let sent = false;
      this.readable = new ReadableStream({
        pull(controller) {
          elapsed = 25000;
          controller.enqueue(new TextEncoder().encode(sent ? idleText : idleText.replace('ui.page 0', 'ui.page 4')));
          if (sent) controller.close();
          sent = true;
        },
      }, { highWaterMark: 0 });
      this.writable = new WritableStream({ write() { assert.fail('runtime check must not write'); } });
    },
    async setSignals() {},
    async close() { closed = true; },
  };
  assert.equal(await checkRuntime(port, options().signal), '0.1.0');
  assert.equal(closed, true);
});

withPackage('OpenLuat no implicit version or local package means no burn, even after successful identification', async t => {
  localAssets(t);
  const port = airPort(initial);
  const session = await connectBoard(port, options());
  await assert.rejects(session.flash(), /原版/);
  assert.equal(port.trace.prepared, undefined);
  assert.deepEqual(port.trace.writes, []);
  assert.equal(port.trace.resets, 0);
});

withPackage('OpenLuat lost LPC read includes its address, closes the port and never programs or reboots', async t => {
  localAssets(t);
  const port = airPort(initial, { lostRead: 1026 });
  await assert.rejects(connectBoard(port, options()), error =>
    error.message.includes('LPC 0x21') && error.message.includes('0x0003c000') && error.cause.name === 'NetworkError');
  assert.equal(port.trace.reads, 1026);
  assert.equal(port.trace.prepared, undefined);
  assert.equal(port.trace.resets, 0);
  assert.deepEqual(port.flash, initial);
  assert.equal(port.readable, null);
});
