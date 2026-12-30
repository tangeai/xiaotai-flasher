// USB IDs and runtime handoff follow openLuat/luatos-cli v1.13.0 ec718.rs.
// Web Serial exposes VID/PID, not interface numbers. Identify the app by its
// idle report and the control port by its DIAG reply, never by COM order.
import { abi } from './firmware.mjs';

const runtime = { usbVendorId: 0x19d1, usbProductId: 1 };
const boot = { usbVendorId: 0x17d1, usbProductId: 1 };
export function downloadRate(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isInteger(value) && value >= 100 && value <= 3276700 && value % 100 === 0 ? value : null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function macHost(nav = navigator) {
  const os = nav.userAgentData?.platform;
  return (!os || os === 'macOS') && (nav.platform ? /^(MacIntel|macOS)$/.test(nav.platform) : os === 'macOS');
}

function matches(port, filter) {
  const info = port.getInfo();
  return info.usbVendorId === filter.usbVendorId && info.usbProductId === filter.usbProductId;
}

async function granted(serial) {
  const ports = (await serial.getPorts()).filter(p => p.connected !== false);
  return { running: ports.filter(p => matches(p, runtime)), loaders: ports.filter(p => matches(p, boot)) };
}

export async function runtimePorts(serial = navigator.serial) {
  const { running, loaders } = await granted(serial);
  if (loaders.length || running.length > 3) {
    throw new Error('请只连接一块合宙板。若已进入下载模式，请点「选择下载口」。');
  }
  return running;
}

// Some drivers publish the interfaces of the composite device separately.
// Give existing permissions a chance to appear before opening the chooser.
export async function initialPorts(signal, serial = navigator.serial) {
  let ports = await runtimePorts(serial);
  if (ports.length < 2) {
    await sleep(200);
    signal.throwIfAborted();
    ports = await runtimePorts(serial);
  }
  return ports;
}

export async function choosePort(download, serial = navigator.serial) {
  const filter = download ? boot : runtime;
  const port = await serial.requestPort({ filters: [filter] });
  if (!matches(port, filter)) throw new Error('USB 端口与当前步骤不匹配。');
  const { running, loaders } = await granted(serial);
  if (!(download ? loaders : running).includes(port) || loaders.length !== (download ? 1 : 0) ||
      running.length > (download ? 0 : 3)) {
    throw new Error('端口状态不明确，请只接一块目标板，等待 USB 重新枚举后重试。');
  }
  return port;
}

class NoReply extends Error {}

async function bounded(task, ms, signal) {
  let timer;
  let stop;
  const until = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new NoReply('USB 串口超时。')), ms);
    stop = () => reject(signal.reason);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
  try {
    return await Promise.race([task, until]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export async function openPort(port, download, signal, mac = download && macHost(), rate = 921600) {
  signal.throwIfAborted();
  if (!matches(port, download ? boot : runtime)) throw new Error('USB 设备不匹配。');
  const baudRate = download ? downloadRate(rate) : 115200;
  if (!baudRate) throw new Error('下载波特率无效。');
  await port.open({ baudRate, bufferSize: 131072 });
  let reader, writer, pending;
  let buffer = new Uint8Array();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await Promise.allSettled([
      reader && bounded(reader.cancel(), 1200),
      writer && bounded(writer.abort(), 1200),
    ]);
    reader?.releaseLock();
    writer?.releaseLock();
    await bounded(port.close(), 1500);
  }

  try {
    signal.throwIfAborted();
    await bounded(port.setSignals(download ? { dataTerminalReady: true }
      : { dataTerminalReady: true, requestToSend: true }), 2500, signal);
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }

  async function receive(timeout) {
    signal.throwIfAborted();
    // Keep the pending read if the optional ROM status byte times out.
    pending ??= reader.read();
    const { done, value } = await bounded(pending, timeout, signal);
    pending = undefined;
    if (done) throw new Error('USB 设备已断开。');
    return value;
  }

  async function read(length, timeout = 4800) {
    const end = performance.now() + timeout;
    while (buffer.length < length) {
      const remaining = end - performance.now();
      if (remaining <= 0) throw new NoReply('USB 回包不完整。');
      const next = await receive(remaining);
      if (!buffer.length) buffer = next;
      else {
        const joined = new Uint8Array(buffer.length + next.length);
        joined.set(buffer);
        joined.set(next, buffer.length);
        buffer = joined;
      }
    }
    const result = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return result;
  }

  async function send(bytes) {
    if (port.connected === false) throw new Error('USB 设备已断开。');
    if (buffer.length) throw new Error('存在未预期的串口数据，已停止发送。');
    const step = mac ? 64 : bytes.length;
    for (let offset = 0; offset < bytes.length; offset += step) {
      if (offset) await sleep(1);
      signal.throwIfAborted();
      const part = bytes.subarray(offset, offset + step);
      const timeout = 4800 + Math.min(30000, Math.ceil(part.length * 10000 / baudRate));
      await bounded(writer.write(part), timeout, signal);
    }
  }

  async function sync(token, isRom) {
    for (let n = 0; n < 4; n++) {
      await send(token);
      await sleep(2);
      await send(token);
      await sleep(2);
      let echo;
      try {
        echo = await read(4, 900);
      } catch (error) {
        if (error instanceof NoReply && !buffer.length) continue;
        throw error;
      }
      if (!echo.every((byte, i) => byte === token[i])) break;
      if (isRom) {
        try {
          if ((await read(1, 120))[0] !== 0) break;
        } catch (error) {
          if (!(error instanceof NoReply)) throw error;
        }
      }
      return;
    }
    throw new Error('下载握手失败。请核对下载口，按住 BOOT 复位后重新选择。');
  }
  return { read, send, sync, receive, close, mac, baudRate };
}

export function runtimeStatus(text) {
  const data = new Map();
  const activity = ['live.call.state', 'live.ai.active', 'live.feature.owner'];
  let version;
  for (const [, key, value] of text.matchAll(/\[XT\] (app\.\d+\.\d+\.\d+|base\.abi|app\.abi|live\.[a-z._0-9]+) (-?\d{1,11})(?=\s)/g)) {
    if (/^app\.\d/.test(key)) {
      if (+value !== 0 || (version && version !== key.slice(4))) throw new Error('运行版本不稳定。');
      version = key.slice(4);
    } else {
      if (key.endsWith('.abi') && +value !== abi && +value !== abi - 2 ** 32) throw new Error('底包或应用 ABI 不匹配。');
      // MI_06 may open mid-report. Discard the initial tail and incomplete
      // activity reports at the next page update, even on the same page.
      const pageBoundary = key === 'live.ui.page' &&
        (data.get(key) !== +value || !activity.every(field => data.has(field)));
      if (pageBoundary || (activity.includes(key) && data.has(key))) {
        for (const field of activity) data.delete(field);
      }
      data.set(key, +value);
    }
  }
  if (!version || !data.has('base.abi') || !data.has('app.abi')) return null;
  const idle = [0, 11].includes(data.get('live.ui.page')) &&
    [0, 5, 6].includes(data.get('live.call.state')) && data.get('live.ai.active') === 0 &&
    data.get('live.feature.owner') === 0;
  return { version, idle };
}

export async function checkRuntime(port, signal, observe) {
  const io = await openPort(port, false, signal);
  try {
    const decoder = new TextDecoder();
    let text = '';
    // Idle telemetry is periodic. A fresh boot can take almost 22 seconds
    // after opening MI_06, so allow one more report and return on the first match.
    const end = performance.now() + 40_000;
    while (performance.now() < end) {
      let value;
      try {
        value = await io.receive(end - performance.now());
      } catch (error) {
        if (error instanceof NoReply) break;
        throw error;
      }
      text += decoder.decode(value, { stream: true });
      if (text.length > 1024 * 1024) throw new Error('运行口数据异常。');
      observe?.(text);
      const state = runtimeStatus(text);
      if (state?.idle) return state.version;
    }
    throw new Error('未检测到空闲的小钛应用。请退出通话、录音并回到首页，选择用户口 MI_06。');
  } finally {
    await io.close();
  }
}

// Read only previously granted runtime ports in parallel. Release every reader
// before probing the other interface. MI_02 can be silent or already printing
// 0x7E frames. Neither is sufficient to authorize reset.
export async function findRuntime(ports, signal) {
  if (!ports.length || ports.length > 3) throw new Error('请只连接一块合宙板。');
  if (ports.length === 1) return { port: ports[0], ports, version: await checkRuntime(ports[0], signal) };
  const stop = new AbortController();
  const scan = AbortSignal.any([signal, stop.signal]);
  const candidates = new Set(ports);
  const apps = new Set();
  const reads = ports.map(async port => {
    const version = await checkRuntime(port, scan, text => {
      if (text.includes('[XT]')) apps.add(port);
      if (!text.startsWith('\x7e') || apps.has(port)) candidates.delete(port);
    });
    return { port, version };
  });
  let info;
  try {
    info = await Promise.any(reads);
  } catch (error) {
    signal.throwIfAborted();
    throw error.errors[ports.findIndex(port => apps.has(port))] ?? error.errors[0];
  } finally {
    stop.abort();
    const results = await Promise.allSettled(reads);
    results.forEach((r, i) => {
      if (r.status === 'rejected' && r.reason !== scan.reason) candidates.delete(ports[i]);
    });
  }
  signal.throwIfAborted();
  if (apps.size !== 1) throw new Error('检测到多个运行口，请只连接一块合宙板。');
  return { ...info, ports, control: candidates.size === 1 ? [...candidates][0] : null };
}

// Also covers a user port picked explicitly when MI_02 was already granted.
// Repeat the passive checks if more interfaces arrived during the idle report.
export async function findPair(ports, signal, serial = navigator.serial) {
  const info = await findRuntime(ports, signal);
  if (info.control || ports.length === 3) return info;
  const latest = await runtimePorts(serial);
  signal.throwIfAborted();
  if (!ports.every(p => latest.includes(p))) throw new Error('运行口已变化，请重新连接。');
  if (latest.length === ports.length) return info;
  const pair = await findRuntime(latest, signal);
  if (pair.port !== info.port || pair.version !== info.version) throw new Error('运行口已变化，请重新连接。');
  return pair;
}

// EC718 USB DIAG 0x00 opens the print channel without a reset. The +HW
// format string and length-prefixed model are in one escaped HDLC frame.
// Ignore other reports (which can include personal data) and never log them.
async function identifyControl(io) {
  // The argument is a 13-byte string preceded by its uint32 LE size, padded to 4 bytes.
  const model = new TextEncoder().encode('+HW: %s\0\x0d\0\0\0Air780EHV_A11\0\0\0');
  await io.send(Uint8Array.of(0x7e, 0, 0, 0x7e));
  const end = performance.now() + 1500;
  let frame;
  let escaped = false;
  while (performance.now() < end) {
    let bytes;
    try {
      bytes = await io.receive(end - performance.now());
    } catch (error) {
      if (error instanceof NoReply) break;
      throw error;
    }
    for (const byte of bytes) {
      if (byte === 0x7e) {
        if (!escaped && frame?.length === 12 + model.length &&
            frame.slice(4, 8).every(b => !b) && model.every((b, i) => frame[12 + i] === b)) return;
        frame = [];
        escaped = false;
      } else if (frame) {
        if (frame.length >= 12 + model.length || (escaped && byte !== 0x5d && byte !== 0x5e)) frame = null;
        else if (byte === 0x7d) escaped = true;
        else {
          frame.push(escaped ? byte ^ 0x20 : byte);
          escaped = false;
        }
      }
    }
  }
  throw new Error('未收到 Air780EHV_A11 型号应答，未复位。请核对 MI_02 或按住 BOOT 复位。');
}

export async function switchSerial(info, control, signal, serial = navigator.serial) {
  if (control === info.port) throw new Error('请选择切换口 MI_02，不要重复选择用户口。');
  const recheck = async () => {
    const ports = await runtimePorts(serial);
    signal.throwIfAborted();
    if (performance.now() - info.time > 60000 || !ports.includes(info.port) || !ports.includes(control) ||
        (control === info.control && (ports.length !== info.ports.length || ports.some(p => !info.ports.includes(p))))) {
      throw new Error('运行口已变化或检查已超时，请重新连接。');
    }
  };
  await recheck();
  await enterBoot(control, signal, recheck);
}

// Only follow a handoff we initiated with no loader present. If the board
// returns to runtime, a later loader can no longer be attributed to this reset.
async function pollLoader(signal, serial, onMissing) {
  const start = performance.now();
  const end = start + 20000;
  let last;
  let leftRuntime = false;
  while (performance.now() < end) {
    signal.throwIfAborted();
    const { running, loaders } = await bounded(granted(serial), end - performance.now(), signal);
    signal.throwIfAborted();
    if (loaders.length > 1) throw new Error('检测到多个下载口，请只连接一块合宙板。');
    if (!running.length) leftRuntime = true;
    else if (leftRuntime) throw new Error('运行口已重新出现，请回到小钛首页后重新连接。');
    const port = running.length ? null : loaders[0];
    if (port && port === last) return port;
    last = port;
    if (leftRuntime && !port && onMissing && performance.now() - start >= 1200) {
      onMissing();
      onMissing = null;
    }
    await sleep(200);
  }
  signal.throwIfAborted();
  if (!leftRuntime) throw new Error('运行口仍在线，请回到小钛首页后重新连接。');
  return null;
}

// Offer first-time permission without ending automatic discovery. Lock in
// the click's chooser promise before aborting the poll, so only one can win.
export async function waitForLoader(signal, serial = navigator.serial, offerChoice) {
  const stop = new AbortController();
  const watch = AbortSignal.any([signal, stop.signal]);
  try {
    return await new Promise((resolve, reject) => {
      pollLoader(watch, serial, () => offerChoice?.(() => {
        if (watch.aborted) return;
        resolve(choosePort(true, serial));
        stop.abort();
      })).then(resolve, reject);
    });
  } finally {
    stop.abort();
  }
}

export async function enterBoot(port, signal, recheck) {
  const io = await openPort(port, false, signal);
  try {
    await sleep(80);
    await identifyControl(io);
    await recheck();
    await io.send(new TextEncoder().encode('AT+ECRST=delay,799\r\n'));
    await sleep(200);
    await io.send(Uint8Array.of(0x7e, 0, 2, 0x7e));
    await sleep(800);
  } finally {
    // The runtime USB device normally disappears as soon as DIAG is accepted.
    await io.close().catch(() => {});
  }
}
