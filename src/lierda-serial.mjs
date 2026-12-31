import { LocalizedError, t, localizedMessage } from './i18n.mjs';
import { verifyLierdaAgentBoot } from './lierda-agentboot.mjs';
// Host-side protocol adapted from yuzhan-tech/ectool v0.1.0 (MIT).
// d8b472126a9a070439df6b3c5677071a01b0c026
// https://github.com/yuzhan-tech/ectool/tree/d8b472126a9a070439df6b3c5677071a01b0c026
// See public/vendor/ectool-LICENSE.txt for the upstream notice.

const DOWNLOAD_VENDOR = 0x17d1;
const DOWNLOAD_PRODUCT = 0x0001;
const USB_BAUD = 921_600;
const MAC_WRITE_BYTES = 64;
// With the 8-byte header and CRC32, one acknowledged AgentBoot frame fits in a 60-byte write.
const MAC_AGENT_PAYLOAD_BYTES = 48;
const MAC_DATA_REPLY_MS = 4_800;

export function isLierdaMac(nav = globalThis.navigator) {
  // A contradictory Windows platform must never enable the Mac transport.
  const platform = nav?.platform;
  const reported = nav?.userAgentData?.platform;
  if (reported && reported !== 'macOS') return false;
  return platform ? /^(macOS|MacIntel)$/u.test(platform) : reported === 'macOS';
}

// AgentBoot stores the requested baud rate in units of 100 in a 15-bit field.
export function parseLierdaBaudrate(value) {
  if (typeof value === 'string' && /^[0-9]+$/u.test(value)) value = Number(value);
  return Number.isInteger(value) && value >= 100 && value <= 0x7fff * 100 && value % 100 === 0
    ? value : null;
}

// FlashToolCLI maps EC718M2 chip revisions V0/V1/V2 to these DLBOOT ROM IDs.
const EC718M2_ROM_IDS = ['0000000103030000', '0000000203030000', '0000000303030000'];
const LPC_CHIP_INFO_ADDRESS = 0xe0000000;

const ROM_SYNC = 0x2b02d300;
const LPC_SYNC = 0x2b02d3cd;
const AGENT_SYNC = 0x2b02d3aa;
const HEAD_IMAGE = 0x54494d48;
const AGENT_IMAGE = 0x4f424d49;
const ROM_COMMANDS = {
  version: 0x20,
  selectImage: 0x21,
  verifyImage: 0x22,
  dataHead: 0x31,
  downloadData: 0x32,
  done: 0x3a,
};
const LPC_READ_MEM = 0x21;
// Resident image on the verified EC718PM/HM USB AgentBoot target.
const USB_AGENT_RAM_BASE = 0x00401000;
const LPC_FLASH_BLOCK_READ = 0x24;
const LPC_FLASH_BLOCK_SIZE = 0x10000;
const SERIAL_TIMEOUT_MS = 800;
const WRITE_TIMEOUT_MS = 3_000;
const SYNC_ATTEMPTS = 5;
const MAX_ROM_DATA_CHUNK = 0x10000;
const MAX_ROM_RESPONSE = 12;
const RESPONSE_HEADER_LENGTH = 6;
const EMPTY = new Uint8Array(0);

class SerialTimeout extends LocalizedError {}
class SyncMismatch extends LocalizedError {}
class AtPortClosed extends LocalizedError {}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function deferredSerialResult() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export async function waitForSerialOperation(task, signal) {
  if (!signal) return task;
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([cancelled, task]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function withTimeout(task, ms, detail, signal) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SerialTimeout(detail)), Math.max(0, ms));
  });
  try {
    return await waitForSerialOperation(Promise.race([task, timeout]), signal);
  } finally {
    clearTimeout(timer);
  }
}

export const AT_VENDOR = 0x3505;
export const AT_PRODUCT = 0x0003;
const AT_BAUD = 115_200;
const AT_REPLY_LIMIT = 4096;
const AT_DRAIN_MS = 80;
const AT_REPLY_MS = 1600;
const QDLOADER_WAIT_MS = 8_000;
const QDLOADER_POLL_MS = 80;
const atProbe = new TextEncoder().encode('AT\r\n');
const atIdentity = new TextEncoder().encode('ATI\r\n');
const atDownload = new TextEncoder().encode('AT+ECRST=delay,599\r\n');

// The Lierda Windows AT interface PDO exposes VID_3505 but can omit the PID.
// The chooser label and an actual AT response identify the function of the port.
export const lierdaAtFilter = Object.freeze({ usbVendorId: AT_VENDOR });
export const lierdaDownloadFilter = Object.freeze({
  usbVendorId: DOWNLOAD_VENDOR,
  usbProductId: DOWNLOAD_PRODUCT,
});

export function isLierdaAtPort(port) {
  const info = port?.getInfo?.();
  return info?.usbVendorId === AT_VENDOR &&
    (info.usbProductId === undefined || info.usbProductId === AT_PRODUCT);
}

export function isDownloadPort(port) {
  const info = port?.getInfo?.();
  return info?.usbVendorId === DOWNLOAD_VENDOR && info.usbProductId === DOWNLOAD_PRODUCT;
}

export async function selectLierdaPort(serial, { downloadOnly = false, chooseOther = false } = {}) {
  if (!chooseOther) {
    const getPermitted = async () => (await serial.getPorts()).filter((port) =>
      port.connected !== false && (isDownloadPort(port) || (!downloadOnly && isLierdaAtPort(port))),
    );
    let permitted = await getPermitted();
    if (permitted.length === 0 && !downloadOnly) {
      // Let Windows finish publishing an already authorized USB interface.
      await wait(200);
      permitted = await getPermitted();
    }
    if (permitted.length === 1) return permitted[0];
    if (!downloadOnly && permitted.length > 1 && permitted.length <= 3 && permitted.every(isLierdaAtPort)) {
      // Windows may expose the same VID and omit the PID for the AT, log
      // and UART interfaces. Probe only ports this page can already access.
      const results = await Promise.allSettled(permitted.map(identifyLierdaAtPort));
      const matches = permitted.filter((_, i) => results[i].status === 'fulfilled' && results[i].value);
      if (matches.length === 1 && results.every(result => result.status === 'fulfilled')) {
        return matches[0];
      }
    }
  }
  if (globalThis.navigator?.userActivation?.isActive === false) {
    throw new LocalizedError('无法自动确认串口，请点击「选择其他串口」。');
  }
  if (downloadOnly) return serial.requestPort({ filters: [lierdaDownloadFilter] });
  return serial.requestPort({ filters: [lierdaAtFilter, lierdaDownloadFilter] });
}

function newDownloadPorts(ports, previous) {
  return ports.filter((port) => port.connected !== false && isDownloadPort(port) && !previous.has(port));
}

function previousDownloadPortsStillConnected(previous, ports) {
  // A reconnected device can receive a new SerialPort object. Its arrival
  // cannot be attributed to the AT reboot if another loader disappeared.
  return [...previous].every(port => port.connected !== false && ports.includes(port));
}

function atPortDisconnected(atPort, ports) {
  if (!atPort) return true;
  return typeof atPort.connected === 'boolean' ? !atPort.connected : !ports.includes(atPort);
}

// A WebUSB AT device never appears in serial.getPorts(). Closing its handle
// is not evidence of removal. Native serial ports keep the synchronous check.
function isMacUsbAt(atPort) {
  return isLierdaMac() && typeof atPort?.usbDisconnected === 'function';
}

function macUsbDisconnected(atPort) {
  return withTimeout(atPort.usbDisconnected(), SERIAL_TIMEOUT_MS, '等待 QDLoader 超时。');
}

export async function selectLierdaDownloadPort(serial, { atPort, previousPorts }, { forceChooser = false } = {}) {
  const previous = new Set(previousPorts.filter(isDownloadPort));
  if (!forceChooser) {
    const ports = await serial.getPorts();
    const candidates = newDownloadPorts(ports, previous);
    if (candidates.length === 1
        && (isMacUsbAt(atPort) ? await macUsbDisconnected(atPort) : atPortDisconnected(atPort, ports))
        && previousDownloadPortsStillConnected(previous, ports)) return candidates[0];
  }

  const selected = await serial.requestPort({ filters: [lierdaDownloadFilter] });
  if (!isDownloadPort(selected) || selected.connected === false) {
    throw new LocalizedError('请选择已连接的 Lierda QDLoader 下载口。');
  }
  if (previous.has(selected)) throw new LocalizedError('该下载口在切换前已连接。请选择刚进入下载模式的设备。');
  const disconnected = isMacUsbAt(atPort)
    ? await macUsbDisconnected(atPort) : atPortDisconnected(atPort, await serial.getPorts());
  if (!disconnected) {
    throw new LocalizedError('原 AT 串口尚未断开，请等待设备进入下载模式。');
  }
  return selected;
}

function atReplies(reader, signal) {
  const decoder = new TextDecoder();
  let pending;
  let text = '';

  async function readChunk(deadline) {
    signal?.throwIfAborted();
    pending ??= reader.read();
    // Reuse a read after a timeout, including when it completes while the
    // subsequent AT write is pending. Otherwise its reply would be lost.
    const result = await withTimeout(pending, deadline - performance.now(), '等待 AT 应答超时。', signal);
    pending = undefined;
    signal?.throwIfAborted();
    if (result.done) throw new AtPortClosed('AT 串口已断开。');
    return result.value;
  }

  return {
    async discardPending() {
      const deadline = performance.now() + AT_DRAIN_MS;
      try {
        while (performance.now() < deadline) await readChunk(deadline);
      } catch (error) {
        if (!(error instanceof SerialTimeout)) throw error;
      }
    },
    async readResult(timeoutMs, onLine) {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        text += decoder.decode(await readChunk(deadline), { stream: true });
        let end;
        while ((end = text.indexOf('\n')) !== -1) {
          const line = text.slice(0, end).replace(/\r$/u, '');
          text = text.slice(end + 1);
          if (line === 'OK') return true;
          if (line === 'ERROR' || /^\+(?:CME|CMS) ERROR:/u.test(line)) return false;
          onLine?.(line.trim());
        }
        if (text.length > AT_REPLY_LIMIT) throw new LocalizedError('当前串口未返回有效的 AT 应答。');
      }
      throw new SerialTimeout('等待 AT 应答超时。');
    },
    clear() { text = ''; },
  };
}

async function withLierdaAtPort(port, signal, usePort) {
  if (!isLierdaAtPort(port)) throw new LocalizedError('请选择设备的 Lierda At Port。');
  if (port.readable || port.writable) throw new LocalizedError('请先关闭占用 AT 串口的日志或串口工具。');
  signal?.throwIfAborted();
  let reader;
  let writer;
  let opened = false;
  try {
    const opening = port.open({ baudRate: AT_BAUD, dataBits: 8, stopBits: 1,
      parity: 'none', flowControl: 'none' });
    try {
      await withTimeout(opening, WRITE_TIMEOUT_MS, '打开 AT 串口超时。', signal);
      opened = true;
    } catch (error) {
      // Release even if an OS-level open completes after our deadline.
      if (error instanceof SerialTimeout || signal?.aborted) opening.then(() => port.close()).catch(() => {});
      throw error;
    }
    signal?.throwIfAborted();
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    const replies = atReplies(reader, signal);
    await replies.discardPending();
    signal?.throwIfAborted();
    return await usePort(writer, replies);
  } finally {
    if (writer && signal?.aborted) writer.abort(signal.reason).catch(() => {});
    writer?.releaseLock();
    if (reader) {
      try {
        await withTimeout(reader.cancel(), SERIAL_TIMEOUT_MS, '关闭 AT 读取流超时。', signal);
      } catch {
        // A device reset can already have errored the stream.
      } finally {
        reader.releaseLock();
      }
    }
    if (opened && (port.readable || port.writable)) {
      try {
        await withTimeout(port.close(), SERIAL_TIMEOUT_MS, '关闭 AT 串口超时。', signal);
      } catch (error) {
        if (port.connected !== false && (port.readable || port.writable)) throw error;
      }
    }
  }
}

async function probeLierdaIdentity(writer, replies, timeoutMs = AT_REPLY_MS, signal) {
  let vendor = false;
  await withTimeout(writer.write(atIdentity), WRITE_TIMEOUT_MS, '发送 ATI 校验命令超时。', signal);
  try {
    const acknowledged = await replies.readResult(timeoutMs, (line) => {
      // Factory firmware can put the manufacturer, base and revision on one line.
      if (line === 'Lierda' || /^Lierda,[ \t]+([A-Z0-9_]+)[ \t]+\1_V[0-9]+$/u.test(line)) vendor = true;
    });
    return acknowledged && vendor;
  } catch (error) {
    if (!(error instanceof SerialTimeout)) throw error;
    return false;
  }
}

function identifyLierdaAtPort(port) {
  return withLierdaAtPort(port, undefined, probeLierdaIdentity);
}

/** Verify the Lierda AT interface, then send the download reboot once. */
export async function requestLierdaDownloadMode(port, {
  signal, log = () => {}, timeoutMs = AT_REPLY_MS, onDownloadRequested, onDownloadSent, onDownloadRejected,
} = {}) {
  return withLierdaAtPort(port, signal, async (writer, replies) => {
    await withTimeout(writer.write(atProbe), WRITE_TIMEOUT_MS, '发送 AT 校验命令超时。', signal);
    if (!await replies.readResult(timeoutMs)) throw new LocalizedError('AT 校验失败，请选择 Lierda At Port。');
    log(t('AT 串口校验通过。'));
    replies.clear();
    signal?.throwIfAborted();
    if (!await probeLierdaIdentity(writer, replies, timeoutMs, signal)) {
      throw new LocalizedError('ATI 未确认串口厂商为利尔达。请选择 Mobile AT Interface，或手动进入下载模式后选择 QDLoader。');
    }
    replies.clear();
    signal?.throwIfAborted();
    onDownloadRequested?.();
    await withTimeout(writer.write(atDownload), WRITE_TIMEOUT_MS, '发出下载复位命令未得到确认。', signal);
    log(t('已发送一次下载复位命令，等待 QDLoader。'));
    onDownloadSent?.();

    let acknowledged;
    try {
      acknowledged = await replies.readResult(timeoutMs);
    } catch (error) {
      signal?.throwIfAborted();
      // Some firmware versions disconnect USB before the reset reply arrives.
      if (!(error instanceof SerialTimeout || error instanceof AtPortClosed)
          && port.connected !== false && port.readable && error.name !== 'NetworkError') throw error;
      return { acknowledged: false };
    }
    if (!acknowledged) {
      onDownloadRejected?.();
      throw new LocalizedError('设备拒绝进入下载模式。');
    }
    return { acknowledged: true };
  });
}

/** Wait for a new, already permitted QDLoader port. The chooser stays in the UI. */
export async function waitForLierdaDownloadPort(serial, {
  previousPorts = [], atPort, signal, timeoutMs = QDLOADER_WAIT_MS,
} = {}) {
  const previous = new Set(previousPorts.filter(isDownloadPort));
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    let ports;
    try {
      ports = await withTimeout(serial.getPorts(), deadline - performance.now(), '等待 QDLoader 超时。', signal);
    } catch (error) {
      if (error instanceof SerialTimeout) break;
      throw error;
    }
    signal?.throwIfAborted();
    if (!previousDownloadPortsStillConnected(previous, ports)) return null;
    const candidates = newDownloadPorts(ports, previous);
    if (candidates.length > 1) throw new LocalizedError('检测到多个 QDLoader，请只连接要烧录的设备。');
    if (candidates.length === 1
        && (isMacUsbAt(atPort) ? await macUsbDisconnected(atPort) : atPortDisconnected(atPort, ports))) return candidates[0];
    await wait(Math.min(QDLOADER_POLL_MS, Math.max(0, deadline - performance.now())));
  }
  signal?.throwIfAborted();
  return null;
}

export async function chooseLierdaDownloadPort(serial, transition, { signal, offerManualChoice, pollAfter }) {
  const automatic = new AbortController();
  const automaticSignal = signal ? AbortSignal.any([signal, automatic.signal]) : automatic.signal;
  const choice = deferredSerialResult();
  let choosing = false;
  let finished = false;
  async function discover() {
    if (pollAfter) await waitForSerialOperation(pollAfter, automaticSignal);
    return waitForLierdaDownloadPort(serial, { ...transition, signal: automaticSignal });
  }
  try {
    signal?.throwIfAborted();
    offerManualChoice(() => {
      if (finished || choosing || signal?.aborted) return;
      choosing = true;
      // Invoke the browser chooser in the user's click, before awaiting serial enumeration.
      selectLierdaDownloadPort(serial, transition, { forceChooser: true }).then(choice.resolve, choice.reject);
      automatic.abort();
    });
    discover().then(
      port => { if (!choosing) choice.resolve(port); },
      error => { if (!choosing) choice.reject(error); },
    );
    return await waitForSerialOperation(choice.promise, signal);
  } finally {
    finished = true;
    automatic.abort();
  }
}

function bytesHex(bytes, separator = "") {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(separator);
}

function putWord(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value, true);
}

function wordAt(bytes, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function words(...values) {
  const bytes = new Uint8Array(values.length * 4);
  values.forEach((value, index) => putWord(bytes, index * 4, value));
  return bytes;
}

function crc8Maxim(bytes) {
  let crc = 0;
  for (const value of bytes) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0x8c : 0);
    }
  }
  return crc;
}

function crc32(bytes, ...chunks) {
  let crc = 0xffffffff;
  for (const chunk of [bytes, ...chunks]) {
    for (const byte of chunk) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function serialIO(reader, writer, baudrate, connectSignal, mac) {
  let macData = false;
  let buffered = EMPTY;
  let pendingRead;
  let transmitUntil = 0;
  // 8N1 uses ten wire bits per byte. Slower ports may also acknowledge a
  // Web Serial write while its bytes are still queued by the driver.
  const wireTime = (bytes) => baudrate < USB_BAUD ? Math.ceil(bytes * 10_000 / baudrate) : 0;

  return {
    finishConnection() {
      // A connection cancellation must never affect a later Flash write.
      connectSignal = undefined;
    },

    discardBufferedInput() {
      buffered = EMPTY;
    },

    async write(bytes, downloadData = false, transfer) {
      macData = mac && downloadData;
      if (!mac || (!downloadData && !transfer)) {
        connectSignal?.throwIfAborted();
        const transmitMs = wireTime(bytes.length);
        transmitUntil = Math.max(performance.now(), transmitUntil) + transmitMs;
        await withTimeout(writer.write(bytes), WRITE_TIMEOUT_MS + transmitMs, 'Web Serial 发送超时', connectSignal);
        return;
      }
      // DLBOOT requests a large frame. Split the USB writes, keeping its checksum and ACK.
      const step = MAC_WRITE_BYTES;
      let replyStarted = false;
      if (transfer) {
        transfer.length = bytes.length;
        transfer.sent = 0;
        if (buffered.length) return;
        // AgentBoot cannot acknowledge an incomplete frame. Observe the same
        // read that readExactly will consume, including fragmented replies.
        const deadline = performance.now() + SERIAL_TIMEOUT_MS;
        while (true) {
          pendingRead ??= reader.read();
          // Never wait for a future reply, but reject one already queued before this write.
          const queued = await Promise.race([pendingRead, undefined]);
          if (!queued) break;
          if (queued.done || queued.value.length) return;
          pendingRead = undefined;
          if (performance.now() >= deadline) throw new SerialTimeout('Web Serial 接收超时');
        }
        pendingRead.then(() => { replyStarted = true; }, () => { replyStarted = true; });
      }
      for (let offset = 0; offset < bytes.length; offset += step) {
        if (offset) {
          // Only the ROM path needs multiple USB writes for a single frame.
          await wait(1);
        }
        if (replyStarted) return;
        connectSignal?.throwIfAborted();
        const part = step < bytes.length ? bytes.subarray(offset, offset + step) : bytes;
        const transmitMs = wireTime(part.length);
        const now = performance.now();
        if (transfer) {
          if (transfer.lastWrite !== undefined) transfer.maxGap = Math.max(transfer.maxGap, now - transfer.lastWrite);
          transfer.lastWrite = now;
        }
        transmitUntil = Math.max(now, transmitUntil) + transmitMs;
        await withTimeout(writer.write(part), WRITE_TIMEOUT_MS + transmitMs, 'Web Serial 发送超时', connectSignal);
        if (transfer) transfer.sent += part.length;
      }
    },

    async readExactly(length, timeout = macData ? MAC_DATA_REPLY_MS : SERIAL_TIMEOUT_MS) {
      connectSignal?.throwIfAborted();
      const deadline = Math.max(performance.now(), transmitUntil) + timeout + wireTime(length);
      while (buffered.length < length) {
        // Keep the same pending read if only the deadline expires. An abandoned
        // read would consume the next response ahead of a new read request.
        pendingRead ??= reader.read();
        const { value, done } = await withTimeout(
          pendingRead,
          deadline - performance.now(),
          macData ? localizedMessage('Mac 下载数据应答超时，本段已收到 @0/@1 字节。', buffered.length, length)
            : 'Web Serial 接收超时', connectSignal
        );
        pendingRead = undefined;
        if (done) {
          throw new LocalizedError('Web Serial 下载口已断开');
        }
        const combined = new Uint8Array(buffered.length + value.length);
        combined.set(buffered);
        combined.set(value, buffered.length);
        buffered = combined;
      }
      const result = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      transmitUntil = 0;
      return result;
    },
  };
}

async function synchronize(io, word, label) {
  const token = words(word);
  let lastReply = localizedMessage('未收到完整回包');
  for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt += 1) {
    io.discardBufferedInput();
    await io.write(token);
    await wait(2);
    await io.write(token);
    await wait(2);
    let reply;
    try {
      reply = await io.readExactly(token.length);
    } catch (error) {
      if (error instanceof SerialTimeout) {
        lastReply = error;
        continue;
      }
      throw error;
    }
    lastReply = bytesHex(reply, " ");
    if (wordAt(reply) !== word) {
      continue;
    }

    if (word === ROM_SYNC) {
      try {
        const extra = await io.readExactly(1);
        lastReply += " " + bytesHex(extra);
        if (extra[0] !== 0) {
          continue;
        }
      } catch (error) {
        // EigenComm DLBOOT optionally returns a zero status byte after the echo.
        if (!(error instanceof SerialTimeout)) {
          throw error;
        }
      }
    }

    io.discardBufferedInput();
    return lastReply;
  }
  throw new SyncMismatch(localizedMessage('@0 同步失败，最后一次接收 @1', label, lastReply));
}

async function sendCommand(io, command, payload, { index = 0, lpc = false, agent = false, transfer } = {}) {
  const order = lpc ? 0x4c : 0xcd;
  const inverse = lpc ? 0xb3 : 0x32;
  const downloadData = !lpc && command === ROM_COMMANDS.downloadData;
  const usesCrc = lpc || agent;
  const plainLength = 8 + payload.length;
  const frame = new Uint8Array(plainLength + ((usesCrc || downloadData) ? 4 : 0));
  frame.set([command, index, order, inverse]);
  putWord(frame, 4, payload.length);
  frame.set(payload, 8);

  if (usesCrc) {
    // The CRC32 covers a plain length, before its high wire byte is replaced.
    putWord(frame, plainLength, crc32(frame.subarray(0, plainLength)));
    frame[7] = crc8Maxim(frame.subarray(4, 7));
  } else if (downloadData) {
    let sum = 0;
    for (let offset = 0; offset < plainLength; offset += 1) {
      sum += frame[offset];
    }
    putWord(frame, plainLength, sum);
  }

  // Browser Web Serial does not expose a native per-transaction purge.
  // Discard already buffered input, and fail on an ambiguous command reply.
  if (!transfer) io.discardBufferedInput();
  const label = localizedMessage('@0 命令 0x@1', lpc ? "LPC" : agent ? "AGBOOT" : "DLBOOT", command.toString(16).padStart(2, "0"));
  try {
    await io.write(frame, downloadData, transfer);
    // Mac AgentBoot DATA_HEAD/DATA already wait for a reply on every short frame.
    if (!lpc && (!transfer || command === ROM_COMMANDS.done)) {
      await wait(2);
    }
    const response = await io.readExactly(RESPONSE_HEADER_LENGTH);
    const early = transfer && transfer.sent < transfer.length;
    const responseIndex = downloadData ? (index + 1) & 0xff : index;
    if (early || response[0] !== command || response[1] !== responseIndex
        || response[2] !== order || response[3] !== inverse) {
      let detail = bytesHex(response, " ");
      if (transfer && response[4] && response[5] === 4) {
        // An error frame may echo four unexpected payload bytes. Capture
        // only a CRC-checked diagnostic. Never accept it as an ACK or retry.
        const tail = await io.readExactly(8, 150).catch(() => null);
        if (tail && wordAt(tail, 4) === crc32(response, tail.subarray(0, 4))) {
          detail += ' · ' + t('诊断数据 @0（CRC32 已核对）', bytesHex(tail.subarray(0, 4), ' '));
        }
      }
      throw new LocalizedError(early
        ? localizedMessage('数据帧尚未发完就收到应答，已停发。收到 @0', detail)
        : localizedMessage('回包头与请求不匹配，收到 @0', detail));
    }
    const responseLength = response[5];
    if (!lpc && responseLength > MAX_ROM_RESPONSE) {
      throw new LocalizedError(localizedMessage('回包过长，收到 @0 字节', responseLength));
    }
    let data;
    if (lpc && command === LPC_FLASH_BLOCK_READ && response[4] === 0) {
      // LPC uses 0xfa as a size marker for one fixed 64 KiB storage block.
      if (responseLength !== 0xfa) throw new LocalizedError('外置 Flash 块回读长度标识无效。');
      data = new Uint8Array(LPC_FLASH_BLOCK_SIZE);
      for (let offset = 0; offset < data.length; offset += 4096) {
        data.set(await io.readExactly(4096), offset);
      }
    } else {
      data = responseLength > 0 ? await io.readExactly(responseLength) : EMPTY;
    }
    if (usesCrc) {
      const checksum = await io.readExactly(4);
      if (wordAt(checksum) !== crc32(response, data)) {
        throw new LocalizedError('回包 CRC32 校验失败');
      }
    }
    if (response[4] !== 0) {
      throw new LocalizedError(localizedMessage('设备返回错误状态 0x@0@1', response[4].toString(16).padStart(2, "0"), data.length ? " · " + bytesHex(data, " ") : ""));
    }
    return data;
  } catch (error) {
    throw new LocalizedError(localizedMessage('@0 · @1', label, error), { cause: error });
  }
}

function requireVerifiedUsbRom(romId, detail) {
  if (romId === EC718M2_ROM_IDS[0]) return;
  if (EC718M2_ROM_IDS.includes(romId)) {
    throw new LocalizedError(localizedMessage('已识别移芯 ROM @0。当前网页 AgentBoot 尚未在此版本上验证，请使用配套的 FlashToolCLI。', romId));
  }
  throw new LocalizedError(localizedMessage('下载口 ROM 与已验证的利尔达移芯版本不匹配 · @0', detail));
}

async function checkResidentChipRevision(io) {
  // FlashToolCLI LPCCatchChipInfo reads a 32-byte record. CatchedChipInfo
  // pairs the EC718M2 family name with the little-endian revision at byte 16.
  const info = await readMemory(io, LPC_CHIP_INFO_ADDRESS, 32);
  const family = String.fromCharCode(...info.subarray(0, 7));
  const revision = new DataView(info.buffer, info.byteOffset, info.byteLength).getUint32(16, true);
  if (family !== 'ec718m2' || info[7] !== 0 || revision >= EC718M2_ROM_IDS.length) {
    throw new LocalizedError('无法确认当前芯片的 ROM 修订。请复位设备后重新连接。');
  }
  requireVerifiedUsbRom(EC718M2_ROM_IDS[revision]);
}

async function imageInfo(io, imageId, label, log, agent = false) {
  const options = { agent };
  const version = await sendCommand(io, ROM_COMMANDS.version, EMPTY, options);
  if (!agent) {
    // The ROM returns its eight-byte ID least-significant byte first, followed
    // by optional build information. Vendor profiles use most-significant byte first.
    const romId = bytesHex(version.slice(0, 8).reverse());
    requireVerifiedUsbRom(romId, bytesHex(version, " "));
    log(t('DLBOOT @0 · ROM 版本 @1', label, bytesHex(version, " ")));
  }
  const selected = await sendCommand(io, ROM_COMMANDS.selectImage, EMPTY, options);
  if (selected.length !== 4 || wordAt(selected) !== imageId) {
    throw new LocalizedError(localizedMessage('@0 镜像标识不匹配，收到 @1', label, bytesHex(selected, " ")));
  }
  await sendCommand(io, ROM_COMMANDS.verifyImage, EMPTY, options);
}

async function sendImageData(io, data, agent = false, transfer) {
  let offset = 0;
  let index = 0;
  // Only Mac Flash writes supply transfer. Keep ROM and other platforms' negotiation unchanged.
  if (transfer) transfer.lastWrite = undefined;
  while (offset < data.length) {
    const remaining = data.length - offset;
    const requested = agent && transfer ? Math.min(remaining, MAC_AGENT_PAYLOAD_BYTES) : remaining;
    if (transfer) {
      transfer.offset = offset;
      transfer.length = 0;
    }
    const sizeResponse = await sendCommand(io, ROM_COMMANDS.dataHead, words(requested), { agent, transfer });
    if (sizeResponse.length !== 4) {
      throw new LocalizedError('DATA_HEAD 没有返回 4 字节的传输大小');
    }
    const size = wordAt(sizeResponse);
    if (size === 0 || size > requested || size > MAX_ROM_DATA_CHUNK) {
      throw new LocalizedError(localizedMessage('DATA_HEAD 返回无效传输大小 @0', size));
    }
    await sendCommand(io, ROM_COMMANDS.downloadData, data.subarray(offset, offset + size), { index, agent, transfer });
    offset += size;
    index = (index + 1) & 0xff;
  }
  if (transfer) transfer.length = 0;
  await sendCommand(io, ROM_COMMANDS.done, EMPTY, { agent, transfer });
}

async function imageHeader(length, digest, { id, address, baud, controls }) {
  const header = new Uint8Array(272);
  putWord(header, 0, 0x10000001);       // Header version.
  putWord(header, 4, HEAD_IMAGE);
  putWord(header, 8, 0x20180507);       // Header format date.
  putWord(header, 16, 1);               // One image.
  header[20] = 0xee;                    // SHA-256 hash type.
  new DataView(header.buffer).setUint16(22, baud ? 0x8000 + baud / 100 : 0, true);
  putWord(header, 24, controls);
  putWord(header, 64, id);
  putWord(header, 68, address);
  putWord(header, 72, 0x04010000);      // Default image header load address.
  putWord(header, 76, length);
  header.set(digest, 96);
  const headerDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', header));
  header.set(headerDigest, 32);
  return header;
}

export function flashImageHeader(image) {
  const external = image.role === 'EXT';
  return imageHeader(image.data.length, image.digest, {
    id: image.imageId,
    address: external ? 0 : image.address,
    baud: 0,
    controls: external ? 0 : 4,
  });
}

// The caller opens the QDLoader port at the selected baud rate and asserts DTR first.
async function connectAgent(port, agentBytes, log, baudrate = USB_BAUD, signal, mac = isLierdaMac()) {
  const info = port.getInfo();
  if (info.usbVendorId !== DOWNLOAD_VENDOR || info.usbProductId !== DOWNLOAD_PRODUCT) {
    throw new LocalizedError('请选择 USB 下载口 17D1:0001');
  }
  // The hash applies to the same snapshot sent to the chip.
  signal?.throwIfAborted();
  const agent = agentBytes instanceof Uint8Array ? new Uint8Array(agentBytes) : undefined;
  const digest = await verifyLierdaAgentBoot(agent);
  const header = await imageHeader(agent.length, digest, {
    id: AGENT_IMAGE, address: 0, baud: baudrate, controls: 1,
  });
  signal?.throwIfAborted();
  if (!port.readable || !port.writable) throw new LocalizedError('未打开 QDLoader 串口');
  const reader = port.readable.getReader();
  let writer;
  let closed = false;
  const close = async (abortReason) => {
    if (closed) return;
    closed = true;
    if (writer) {
      if (abortReason !== undefined) writer.abort(abortReason).catch(() => {});
      writer.releaseLock();
    }
    try {
      const cancelling = reader.cancel(abortReason);
      if (abortReason !== undefined) cancelling.catch(() => {});
      else await withTimeout(cancelling, SERIAL_TIMEOUT_MS, '关闭 Web Serial 读取流超时');
    } catch {
      // A physical disconnect can already have errored the read stream.
    } finally {
      reader.releaseLock();
    }
  };
  try {
    writer = port.writable.getWriter();
    const io = serialIO(reader, writer, baudrate, signal, mac);
    let reply;
    try {
      reply = await synchronize(io, ROM_SYNC, 'DLBOOT');
    } catch (error) {
      if (!(error instanceof SyncMismatch)) throw error;
      // Closing QDLoader releases the host port but can leave AgentBoot running in RAM.
      // Only the initial sync can take this path. A ROM/version or transfer error must propagate.
      try {
        await synchronize(io, LPC_SYNC, 'LPC');
      } catch (lpcError) {
        if (!(lpcError instanceof SyncMismatch)) throw lpcError;
        throw new LocalizedError(localizedMessage('@0。@1', error, lpcError), { cause: lpcError });
      }
      // A sync echo can come from a different loader. Check the resident image
      // against the same verified bytes the cold path would upload.
      for (let offset = 0; offset < agent.length; offset += 240) {
        const count = Math.min(240, agent.length - offset);
        const block = await readMemory(io, USB_AGENT_RAM_BASE + offset, count);
        if (!block.every((byte, index) => byte === agent[offset + index])) {
          throw new LocalizedError('设备中的下载程序与网页版本不一致。请复位设备后重新连接。');
        }
      }
      await checkResidentChipRevision(io);
      log(t('已重新连接运行中的下载程序，正在核对设备。'));
      return { io, close };
    }
    log(t('DLBOOT 同步通过 · RX @0', reply.toUpperCase()));
    await imageInfo(io, HEAD_IMAGE, "HEAD", log);
    if (mac) log(t('Mac 下载口分段发送，每段最多 @0 字节。', MAC_WRITE_BYTES));
    await sendImageData(io, header);
    await synchronize(io, ROM_SYNC, localizedMessage('DLBOOT 镜像头后'));
    await imageInfo(io, AGENT_IMAGE, "AgentBoot", log);
    await sendImageData(io, agent);
    await synchronize(io, LPC_SYNC, "LPC");
    log(t('USB AgentBoot 已载入 RAM，LPC 就绪。'));
    return { io, close };
  } catch (error) {
    await close(signal?.reason);
    throw signal?.reason ?? error;
  }
}

async function readMemory(io, address, length) {
  const data = await sendCommand(io, LPC_READ_MEM, words(length, address), { lpc: true });
  if (data.length !== length) {
    throw new LocalizedError(localizedMessage('LPC 回读长度不符，应为 @0，收到 @1', length, data.length));
  }
  return data;
}

export { DOWNLOAD_VENDOR, DOWNLOAD_PRODUCT, USB_BAUD, AGENT_SYNC, LPC_SYNC, HEAD_IMAGE,
  LPC_FLASH_BLOCK_READ, LPC_FLASH_BLOCK_SIZE,
  EMPTY, words, sendCommand, synchronize, imageInfo, sendImageData, imageHeader,
  connectAgent, readMemory };
