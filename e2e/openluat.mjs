import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { binpkg, filename, release, withPackage } from '../test/fixtures/openluat-package.mjs';
import { airPort, airUsb } from '../test/fixtures/openluat.mjs';

let server;
let browser;
let base;
before(async () => {
  server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  base = server.resolvedUrls.local[0];
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

function installUsb({ mac, fault }) {
  const trace = [];
  const idle = '[XT] base.abi ' + (0xd4efc6c4 | 0) + '\n[XT] app.abi ' + (0xd4efc6c4 >>> 0) + '\n' +
    '[XT] app.0.1.0 0\n[XT] live.ui.page 0\n[XT] live.call.state 0\n' +
    '[XT] live.ai.active 0\n[XT] live.feature.owner 0\n';
  const runtime = {
    getInfo: () => ({ usbVendorId: 0x19d1, usbProductId: 1 }),
    async open({ baudRate }) {
      if (baudRate !== 115200) throw new Error('Wrong runtime baud');
      const bytes = new TextEncoder().encode(idle);
      this.readable = new ReadableStream({ start(c) {
        c.enqueue(bytes.subarray(0, 21));
        c.enqueue(bytes.subarray(21));
      } });
      this.writable = new WritableStream({ write(b) { trace.push([...b]); } });
    },
    async close() {
      this.writable = this.readable = null;
      if (fault === 'late' && this === runtime && active.length === 1) active = [runtime, log];
    },
    async setSignals({ dataTerminalReady, requestToSend }) {
      if (!dataTerminalReady || !requestToSend) throw new Error('control lines');
    },
  };
  const log = {
    ...runtime,
    async open() {
      let input;
      this.readable = new ReadableStream({ start(c) { input = c; } });
      this.writable = new WritableStream({ async write(b) {
        trace.push([...b]);
        if (b.join() === '126,0,0,126') {
          const hw = new TextEncoder().encode('+HW: %s\0\x0d\0\0\0Air780EHV_A11\0\0\0');
          input.enqueue(Uint8Array.of(126, 20, 30, 0, 0, 0, 0, 0, 0, 76, 106, 210, 8, ...hw, 126));
        }
        if (b.join() === '126,0,2,126') {
          active = [];
          if (fault === 'paired' || (fault === 'reconnect' && window.loader)) await load();
        }
      } });
    },
  };
  let active = fault === 'paired' ? [log, runtime] : fault === 'late' ? [runtime] : [];
  if (fault === 'late') {
    window.showLoader = load;
    window.showRuntime = () => { active = [runtime, log]; };
  }
  const choices = window.choices = [];
  async function load() {
    const pkg = new Uint8Array(await (await fetch('./simulated-flash.binpkg')).arrayBuffer());
    const view = new DataView(pkg.buffer);
    const initial = new Uint8Array(0x800000).fill(0x55);
    for (let pos = 472; pos < pkg.length;) {
      const len = view.getUint32(pos + 76, true);
      initial.set(pkg.subarray(pos + 364, pos + 364 + len), view.getUint32(pos + 64, true) - 0x800000);
      pos += len + 364;
    }
    if (fault === 'unknown') initial[0x91001] ^= 1;
    window.loader = window.makeAirPort(initial, { [fault]: true, baudRate: window.testRate, lostRead: fault === 'lost' ? 1026 : 0 });
    active = [window.loader];
    return window.loader;
  }
  const serial = {
    async requestPort({ filters }) {
      choices.push(filters[0].usbVendorId);
      if (filters[0].usbVendorId === 0x19d1) {
        if (active.includes(runtime)) {
          active = [runtime, log];
          return log;
        }
        active = [runtime];
        return runtime;
      }
      if (filters[0].usbVendorId !== 0x17d1 || filters[0].usbProductId !== 1) throw new Error('port filter');
      if (fault === 'cancel') throw new DOMException('Cancelled', 'NotFoundError');
      return load();
    },
    async getPorts() {
      if (window.loader?.trace.resets) return [runtime, log];
      return active;
    },
  };
  window.runtimeTrace = trace;
  if (mac) {
    const usb = window.direct = window.makeAirUsb(idle, fault);
    let paired = fault === 'direct';
    const choose = usb.requestDevice;
    usb.requestDevice = async options => {
      choices.push('USB');
      paired = true;
      return choose(options);
    };
    usb.getDevices = async () => paired ? [usb.device] : [];
    const send = usb.device.transferOut;
    usb.device.transferOut = async (ep, bytes) => {
      const result = await send(ep, bytes);
      if (fault === 'direct' && bytes.join() === '126,0,2,126') await load();
      return result;
    };
  }
  if (fault === 'backup') Object.defineProperty(navigator.storage, 'getDirectory', {
    async value() { throw new DOMException('Storage full', 'QuotaExceededError'); },
  });
  Object.defineProperties(navigator, {
    usb: { get() { if (!mac) throw Error('accessed WebUSB on Windows'); return window.direct; } },
    serial: { value: Object.assign(new EventTarget(), serial) },
    platform: { value: mac ? 'MacIntel' : 'Win32' },
    userAgentData: { value: { platform: mac ? 'macOS' : 'Windows' } },
  });
}

async function openPage(t, mac, fault = '') {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 930 } });
  const errors = [];
  t.after(async () => {
    await page.close({ runBeforeUnload: false });
    assert.deepEqual(errors, []);
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript({ content: 'window.makeAirPort = ' + airPort.toString() });
  await page.addInitScript({ content: 'window.makeAirUsb = ' + airUsb.toString() });
  await page.addInitScript(installUsb, { mac, fault });
  page.setDefaultTimeout(50000);
  const catalog = JSON.parse(await readFile(new URL('../boards.json', import.meta.url), 'utf8'));
  const board = catalog.boards.find(b => b.slug === 'openluat-air780ehv');
  if (fault !== 'empty') board.releases.push(release);
  let attempts = 0;
  await page.route('**/board-catalog/boards.json*', route => fault === 'offline'
    ? route.fulfill({ status: 503 }) : route.fulfill({ json: catalog }));
  await page.route('**/simulated-flash.binpkg', route => route.fulfill({ body: binpkg }));
  await page.route('**/board-catalog/firmware/' + filename, route => {
    attempts++;
    if (fault === 'corrupt' && attempts === 1) return route.fulfill({ body: Buffer.alloc(64) });
    return route.fulfill({ body: binpkg });
  });
  await page.goto(base + '?board=openluat-air780ehv');
  await page.locator('.air780').waitFor();
  await page.waitForFunction(() => !document.querySelector('#air-version').textContent.includes('正在读取'));
  assert.equal(await page.locator('#start').isDisabled(), true);
  return page;
}

async function confirmWrite(page) {
  await page.locator('#start').click();
  const modal = page.locator('dialog[open]');
  await modal.getByRole('checkbox').check();
  await modal.getByRole('button', { name: '确认写入' }).click();
}

for (const mac of [false, true]) {
  withPackage('Air780EHV Web Serial · ' + (mac ? 'Mac' : 'Windows'), async t => {
    const page = await openPage(t, mac);
    const button = name => page.getByRole('button', { name, exact: true });
    await button('连接设备').click();
    await button('切换下载模式').click();
    await page.locator('.device-status').filter({ hasText: '等待下载口' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.runtimeTrace),
      [[126, 0, 0, 126], [...new TextEncoder().encode('AT+ECRST=delay,799\r\n')], [126, 0, 2, 126]]);
    await button('选择下载口').click();
    const backup = button('下载烧录前备份');
    await backup.waitFor({ timeout: 90000 });
    assert.deepEqual(await page.evaluate(() => window.choices), [0x19d1, 0x19d1, 0x17d1]);
    await page.locator('#start:enabled').waitFor();
    const download = page.waitForEvent('download');
    await backup.click();
    const file = await download;
    assert.equal((await readFile(await file.path())).length, 0x800000);
    await page.locator('#start').click();
    const modal = page.locator('dialog[open]');
    assert.match(await modal.innerText(), /仅更新 APP/);
    assert.match(await modal.innerText(), /0x00350000 – 0x004d8fff/);
    assert.equal(await button('确认写入').isDisabled(), true);
    await button('返回').click();
    assert.equal(await page.evaluate(() => window.loader.trace.writes.length), 0);
    await confirmWrite(page);
    await button('核验启动').waitFor({ timeout: 120000 });
    assert.equal(await button('USB 核验启动').count(), mac ? 1 : 0);
    if (mac) {
      await button('USB 核验启动').click();
    } else {
      await button('核验启动').click();
    }
    await page.locator('.device-status').filter({ hasText: '启动核验通过' }).waitFor();
    if (mac) {
      assert.deepEqual(await page.evaluate(() => window.direct.events), ['open', 6, 7, 'close']);
      assert.equal(await page.evaluate(() => window.direct.commands.length), 0);
    }
    const result = await page.evaluate(() => window.loader.trace);
    assert.match(await page.locator('#flash-output').innerText(), /备份已保存并核验/);
    const size = await page.evaluate(async () => {
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('openluat-air780ehv');
      for await (const handle of directory.values()) return (await handle.getFile()).size;
    });
    assert.equal(size, 0x800000);
    assert.equal(result.maxWrite, mac ? 64 : 65548);
    assert.deepEqual(result.writes, [[0x350000, 1609728]]);
    assert.equal(result.resets, 1);
  });
}

for (const [host, mode] of [['Windows', 'paired'], ['Mac', 'paired'], ['Mac', 'direct']]) {
  withPackage('Air780EHV one click · ' + host + ' ' + mode + ' · no chooser or automatic burn', async t => {
    const page = await openPage(t, host === 'Mac', mode);
    await page.getByRole('button', { name: '连接设备', exact: true }).click();
    await page.getByRole('button', { name: '断开连接', exact: true }).waitFor({ timeout: 90000 });
    assert.deepEqual(await page.evaluate(() => window.choices), []);
    assert.deepEqual(await page.evaluate(() => window.loader.trace.writes), []);
    assert.equal(await page.evaluate(() => window.loader.trace.prepared), undefined);
    await page.locator('#start:enabled').waitFor();
    assert.equal(await page.evaluate(() => window.runtimeTrace.length), mode === 'direct' ? 0 : 3);
    await page.getByRole('button', { name: '断开连接', exact: true }).click();
    await page.getByRole('button', { name: '连接设备', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.loader.trace.resets), 1);
  });
}

withPackage('Air780EHV reuses all three grants after the first connection without a second chooser', async t => {
  const page = await openPage(t, false, 'reconnect');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('连接设备').click();
  await button('切换下载模式').click();
  await button('选择下载口').click();
  await page.locator('#start:enabled').waitFor();
  assert.deepEqual(await page.evaluate(() => window.choices), [0x19d1, 0x19d1, 0x17d1]);
  await button('断开连接').click();
  await button('连接设备').click();
  await page.locator('#start:enabled').waitFor();
  assert.deepEqual(await page.evaluate(() => window.choices), [0x19d1, 0x19d1, 0x17d1]);
  assert.equal(await page.evaluate(() => window.runtimeTrace.length), 6);
  assert.deepEqual(await page.evaluate(() => window.loader.trace.writes), []);
  await button('断开连接').click();
  await button('连接设备').waitFor();
});

withPackage('Air780EHV picks up late MI_02 and loader permissions while the grant button is visible', async t => {
  const page = await openPage(t, false, 'late');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('连接设备').click();
  await page.locator('.device-status').filter({ hasText: '仍在自动查找' }).waitFor();
  assert.equal(await button('选择下载口').isEnabled(), true);
  await page.evaluate(() => window.showLoader());
  await page.locator('#start:enabled').waitFor();
  assert.deepEqual(await page.evaluate(() => window.choices), []);
  assert.equal(await page.evaluate(() => window.runtimeTrace.length), 3);
  assert.deepEqual(await page.evaluate(() => window.loader.trace.writes), []);
  await button('断开连接').click();
  await button('连接设备').waitFor();
});

test('Air780EHV leaves the loader step if the board has already returned to runtime', async t => {
  const page = await openPage(t, false, 'late');
  await page.getByRole('button', { name: '连接设备', exact: true }).click();
  await page.locator('.device-status').filter({ hasText: '仍在自动查找' }).waitFor();
  await page.evaluate(() => window.showRuntime());
  await page.getByRole('button', { name: '重新连接', exact: true }).waitFor();
  assert.match(await page.locator('#flash-output').innerText(), /运行口已重新出现/);
  assert.deepEqual(await page.evaluate(() => window.choices), []);
  assert.equal(await page.locator('#start').isDisabled(), true);
});

withPackage('Air780EHV rejects a changed base and leaves the device untouched', async t => {
  const page = await openPage(t, false, 'unknown');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.locator('.device-status').filter({ hasText: '兼容清单' }).waitFor();
  assert.equal(await page.locator('#start').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.loader.trace.prepared ?? 0), 0);
});

test('Air780EHV port chooser cancellation cannot enable flashing', async t => {
  const page = await openPage(t, true, 'cancel');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.locator('#flash-output').filter({ hasText: '已取消' }).waitFor();
  assert.equal(await page.locator('#start').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.runtimeTrace.length), 0);
});

withPackage('Air780EHV inspection can exit and reset without issuing burn commands', async t => {
  const page = await openPage(t, false);
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.getByRole('button', { name: '断开连接' }).click();
  await page.locator('#flash-output').filter({ hasText: '已退出下载模式' }).waitFor();
  const trace = await page.evaluate(() => window.loader.trace);
  assert.equal(trace.prepared, undefined);
  assert.equal(trace.resets, 1);
  assert.deepEqual(trace.writes, []);
  assert.equal(await page.locator('#start').isDisabled(), true);
});

withPackage('Air780EHV stops on an invalid data ACK without writing another image or rebooting', async t => {
  const page = await openPage(t, true, 'badAck');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await confirmWrite(page);
  await page.locator('.device-status').filter({ hasText: 'AGBOOT 0x32' }).waitFor();
  const trace = await page.evaluate(() => window.loader.trace);
  assert.equal(trace.prepared, 1);
  assert.equal(trace.resets, 0);
  assert.equal(await page.locator('#start').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '核验启动' }).count(), 0);
});

test('Air780EHV Mac USB handoff uses the verified CDC pair and falls back to the manual loader', async t => {
  const page = await openPage(t, true);
  await page.getByRole('button', { name: 'USB 直连' }).click();
  await page.locator('.device-status').filter({ hasText: '等待下载口' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.direct.events), ['open', 6, 7, 'close', 'open', 2, 3, 'close']);
  assert.equal(await page.evaluate(() => window.direct.commands.length), 3);
  assert.equal(await page.evaluate(() => window.runtimeTrace.length), 0);
  await page.getByRole('button', { name: '取消连接' }).click();
  const busy = await openPage(t, true, 'claimed');
  await busy.getByRole('button', { name: 'USB 直连' }).click();
  await busy.locator('#flash-output').filter({ hasText: '按住 BOOT' }).waitFor();
  assert.equal(await busy.getByRole('button', { name: '选择下载口' }).isEnabled(), true);
  assert.equal(await busy.evaluate(() => window.direct.commands.length), 0);
});

withPackage('Air780EHV layout, language, help, rate, local package and stay-in-loader settings', async t => {
  const page = await openPage(t, false);
  assert.equal(await page.locator('#air-version').inputValue(), '0.1.0');
  assert.equal(await page.locator('#air-version').innerText(), '0.1.0（测试版）');
  assert.equal(await page.locator('#manifest').innerText(), 'v0.1.0-openluat-air780ehv.binpkg');
  assert.equal(await page.locator('#log-tab').getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('button', { name: 'USB 直连' }).count(), 0);
  assert.deepEqual(await page.locator('.device-bar > button').allTextContents(), ['连接设备']);
  assert.equal(await page.locator('#air-port-hint button').innerText(), '选择下载口');
  await page.locator('.language-control select').selectOption('en');
  await page.locator('h1').filter({ hasNotText: '固件烧录' }).waitFor();
  await page.locator('.language-control select').selectOption('zh-CN');
  await page.getByRole('button', { name: '常见问题' }).click();
  await page.locator('#troubleshooting[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#advanced summary').click();
  await page.locator('#air-write-rate').selectOption('custom');
  await page.locator('#air-custom-baud').fill('115201');
  const loader = page.getByRole('button', { name: '选择下载口' });
  assert.equal(await loader.isDisabled(), true);
  await page.locator('#air-custom-baud').fill('115200');
  await page.evaluate(() => { window.testRate = 115200; });
  await page.locator('#air-before-reset').selectOption('manual');
  await page.locator('#air-after-reset').selectOption('stay');
  assert.equal(await page.getByRole('button', { name: '连接设备', exact: true }).count(), 0);
  await loader.click();
  await page.getByRole('button', { name: '断开连接' }).waitFor();
  assert.equal(await page.locator('#air-custom-baud').isDisabled(), true);
  await page.locator('.choices label').last().click();
  const chooser = page.locator('#air-file');
  await chooser.setInputFiles({ name: 'other.binpkg', mimeType: 'application/octet-stream', buffer: Buffer.alloc(32) });
  await page.locator('#start-hint').filter({ hasText: '原版' }).waitFor();
  assert.equal(await page.locator('#start').isDisabled(), true);
  await chooser.setInputFiles({ name: '本地.binpkg', mimeType: 'application/octet-stream', buffer: binpkg });
  await confirmWrite(page);
  await page.locator('#flash-output').filter({ hasText: '已按设置停留' }).waitFor({ timeout: 120000 });
  const trace = await page.evaluate(() => window.loader.trace);
  assert.equal(trace.resets, 0);
  assert.deepEqual(trace.writes, [[0x350000, 1609728]]);
});

withPackage('Air780EHV backup errors and USB detach at confirmation cannot start programming', async t => {
  const page = await openPage(t, false, 'backup');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await confirmWrite(page);
  await page.locator('#flash-output').filter({ hasText: '备份失败' }).waitFor();
  assert.equal(await page.evaluate(() => window.loader.trace.prepared), undefined);
  await page.locator('#start').click();
  await page.locator('dialog[open]').getByRole('checkbox').check();
  await page.evaluate(() => { window.loader.connected = false; window.loader.dispatchEvent(new Event('disconnect')); });
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#start').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.loader.trace.prepared), undefined);
});

withPackage('Air780EHV serial monitor uses runtime ports and excludes simultaneous flashing', async t => {
  const page = await openPage(t, false);
  await page.locator('#log-tab').click();
  await page.getByRole('button', { name: '连接日志串口' }).click();
  await page.getByRole('button', { name: '断开日志串口' }).waitFor();
  await page.locator('#device-log').filter({ hasText: 'live.ui.page' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '选择下载口' }).isDisabled(), true);
  await page.locator('input[aria-label="串口指令"]').fill('test');
  await page.getByRole('button', { name: '发送指令' }).click();
  await page.waitForFunction(() => window.runtimeTrace.length === 1);
  await page.getByRole('button', { name: '断开日志串口' }).click();
  await page.getByRole('button', { name: '连接日志串口' }).waitFor();
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.getByRole('button', { name: '断开连接' }).waitFor();
  await page.locator('#log-tab').click();
  assert.equal(await page.getByRole('button', { name: '连接日志串口' }).isDisabled(), true);
});

test('OpenLuat is opt-in and the original three platforms keep their own routes', async t => {
  const page = await browser.newPage({ locale: 'zh-CN' });
  t.after(() => page.close());
  const catalog = JSON.parse(await readFile(new URL('../boards.json', import.meta.url), 'utf8'));
  await page.route('**/board-catalog/boards.json*', route => route.fulfill({ json: catalog }));
  const loaded = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/\/(?:src\/)?openluat\//.test(request.url())) loaded.push(request.url());
  });
  const platform = page.locator('.device-bar select');
  for (const [group, slug] of [['esp32', 'lckfb-esp32s3'], ['bk7258', 'lckfb-bk7258'], ['lierda', 'lierda-ec718pm-lite']]) {
    await page.goto(base + '?board=' + slug);
    await page.waitForFunction(group => {
      const select = document.querySelector('.device-bar select');
      return select?.value === group && !select.disabled;
    }, group);
    assert.equal(await platform.inputValue(), group);
    assert.equal(await page.locator('#air-board').count(), 0);
    assert.deepEqual(loaded, []);
  }
  await platform.selectOption('__openluat__');
  await page.locator('#air-board').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('board'), 'openluat-air780ehv');
  assert.equal(await page.locator('#start').isDisabled(), true);
  await platform.selectOption('lierda');
  await page.locator('#lierda-board').waitFor();
  assert.equal(await page.locator('#air-board').count(), 0);
  assert.deepEqual(errors, []);
});

test('leaving Air780EHV for BK7258 keeps the chosen platform when the catalog is offline', async t => {
  const page = await openPage(t, false, 'offline');
  await page.locator('.device-bar select').selectOption('bk7258');
  await page.waitForURL(url => url.searchParams.get('board') === 'lckfb-bk7258');
  const platform = page.locator('.device-bar select:enabled');
  assert.equal(await platform.inputValue(), 'bk7258');
  assert.equal(await page.locator('#start').isDisabled(), true);
});

test('Air780EHV has no built-in release and refreshes the catalog without changing board or connecting', async t => {
  const page = await openPage(t, false, 'empty');
  assert.equal(await page.locator('#air-version').inputValue(), '');
  assert.equal(await page.locator('#air-version').isDisabled(), true);
  assert.equal(await page.locator('#manifest').count(), 0);
  const catalog = JSON.parse(await readFile(new URL('../boards.json', import.meta.url), 'utf8'));
  const air = catalog.boards.find(b => b.slug === 'openluat-air780ehv');
  air.releases = [{ ...release, recommended: true, prerelease: false }];
  await page.route('**/board-catalog/boards.json*', route => route.fulfill({ json: catalog }));
  await page.getByRole('button', { name: '刷新固件目录' }).click();
  await page.locator('#manifest').waitFor();
  assert.equal(await page.locator('#air-version').innerText(), '0.1.0（推荐）');
  assert.deepEqual(await page.evaluate(() => window.choices), []);
  assert.equal(await page.locator('#start').isDisabled(), true);
});

withPackage('Air780EHV offline catalog permits inspection and a validated local package only', async t => {
  const page = await openPage(t, false, 'offline');
  assert.equal(await page.locator('#air-version').innerText(), '固件目录暂不可用');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.getByRole('button', { name: '断开连接' }).waitFor();
  assert.equal(await page.locator('#start').isDisabled(), true);
  await page.locator('.choices label').last().click();
  await page.locator('#air-file').setInputFiles({ name: 'airbase.binpkg', mimeType: 'application/octet-stream', buffer: binpkg });
  await page.locator('#start:enabled').waitFor();
  await page.locator('#start').click();
  const modal = page.locator('dialog[open]');
  assert.match(await modal.innerText(), /airbase.binpkg/);
  await modal.getByRole('button', { name: '返回' }).click();
  await page.locator('.choices label').first().click();
  assert.equal(await page.locator('#start').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.loader.trace.prepared), undefined);
});

withPackage('Air780EHV bad online file offers a retry and never reuses a previous authorization', async t => {
  const page = await openPage(t, false, 'corrupt');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.getByRole('button', { name: '重试下载' }).click();
  await page.locator('#start:enabled').filter({ hasText: '开始烧录' }).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await page.evaluate(() => window.loader.trace.prepared), undefined);
});

withPackage('Air780EHV LPC 0x21 loss exits the stale loader step without replaying or writing', async t => {
  const page = await openPage(t, false, 'lost');
  await page.getByRole('button', { name: '选择下载口' }).click();
  await page.locator('.device-status').filter({ hasText: '本次未擦写' }).waitFor();
  assert.match(await page.locator('#flash-output').innerText(), /LPC 0x21.*0x0003c000/);
  assert.equal(await page.getByRole('button', { name: '重新连接' }).isEnabled(), true);
  assert.equal(await page.locator('#start').isDisabled(), true);
  const trace = await page.evaluate(() => window.loader.trace);
  assert.equal(trace.prepared, undefined);
  assert.equal(trace.reads, 1026);
  assert.equal(trace.resets, 0);
});
