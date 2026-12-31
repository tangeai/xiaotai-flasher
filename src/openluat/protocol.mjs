// EC718 USB, matched to openLuat/luatos-cli v1.13.0 (see public/openluat).
// Keep every command single-flight. No retries after a command or data error.
import { digest, flashSize } from './firmware.mjs';

const ROM = 0x2b02d300;
const LPC = 0x2b02d3cd;
const AGENT = 0x2b02d3aa;
const HEADER = 0x54494d48;
const BOOT = 0x4f424d49;
const block = 65536;
const empty = new Uint8Array();
const hex = n => '0x' + n.toString(16).padStart(2, '0');
const put = (b, i, n) => new DataView(b.buffer, b.byteOffset).setUint32(i, n, true);
function word(n) {
  const b = new Uint8Array(4);
  put(b, 0, n);
  return b;
}

function value(b) {
  if (b.length !== 4) throw new Error('应答应为 4 字节。');
  return new DataView(b.buffer, b.byteOffset).getUint32(0, true);
}

function checksum(bytes, crc = 0xffffffff, polynomial = 0xedb88320) {
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? polynomial : 0);
  }
  return crc;
}

function crc32(bytes) {
  return ~checksum(bytes) >>> 0;
}

async function command(io, mode, cmd, payload = empty, index = 0) {
  const tag = mode === LPC ? 0x4c : 0xcd;
  const data = cmd === 0x32;
  const length = 8 + payload.length;
  const frame = new Uint8Array(length + (data || mode !== ROM ? 4 : 0));
  frame.set([cmd, index, tag, tag ^ 255]);
  put(frame, 4, payload.length);
  frame.set(payload, 8);
  if (mode !== ROM) {
    // CRC32 covers the original length, before CRC8 replaces its high byte.
    put(frame, length, crc32(frame.subarray(0, length)));
    frame[7] = checksum(frame.subarray(4, 7), 0, 0x8c);
  } else if (data) {
    put(frame, length, frame.subarray(0, length).reduce((sum, n) => sum + n, 0));
  }

  try {
    await io.send(frame);
    const head = await io.read(6);
    const next = data ? (index + 1) & 255 : index;
    if (head[0] !== cmd || head[1] !== next || head[2] !== tag || head[3] !== (tag ^ 255)) {
      throw new Error('回包头或序号不匹配。');
    }
    const reply = head[5] ? await io.read(head[5]) : empty;
    if (mode !== ROM && value(await io.read(4)) !== crc32(Uint8Array.of(...head, ...reply))) {
      throw new Error('回包 CRC32 校验失败。');
    }
    if (head[4]) throw new Error('设备错误 ' + hex(head[4]));
    return reply;
  } catch (error) {
    const stage = mode === ROM ? 'DLBOOT' : mode === LPC ? 'LPC' : 'AGBOOT';
    throw new Error(stage + ' ' + hex(cmd) + ' · ' + error.message, { cause: error });
  }
}

async function header({ id, address, data }, baud = 0) {
  const b = new Uint8Array(272);
  put(b, 0, 0x10000001);
  put(b, 4, HEADER);
  put(b, 8, 0x20180507);
  put(b, 16, 1);
  b[20] = 0xee;
  if (baud) {
    new DataView(b.buffer).setUint16(22, 0x8000 + baud / 100, true);
    put(b, 24, 1);
  }
  put(b, 64, id);
  put(b, 68, address);
  put(b, 72, 0x04010000);
  put(b, 76, data.length);
  b.set(await digest(data), 96);
  b.set(await digest(b), 32);
  return b;
}

async function transfer(io, mode, id, bytes) {
  await io.sync(word(mode), mode === ROM);
  const revision = await command(io, mode, 0x20);
  if (mode === ROM && (revision.length < 8 || revision[2] !== 3 || revision[3] !== 3)) {
    throw new Error('ROM 与 EC718HM 系列不匹配。');
  }
  if (value(await command(io, mode, 0x21)) !== id) throw new Error('下载程序请求的镜像不匹配。');
  await command(io, mode, 0x22);
  for (let position = 0, index = 0; position < bytes.length; index = (index + 1) & 255) {
    // A Mac AgentBoot frame including its header and CRC fits in one USB transfer.
    // DLBOOT negotiates a large frame and is paced by the transport instead.
    const count = Math.min(bytes.length - position, io.mac && mode === AGENT ? 48 : block);
    const size = value(await command(io, mode, 0x31, word(count)));
    if (!size || size > count) throw new Error('设备协商的分块长度无效。');
    await command(io, mode, 0x32, bytes.subarray(position, position + size), index);
    position += size;
  }
  await command(io, mode, 0x3a);
}

export async function loadAgent(io, agent) {
  await transfer(io, ROM, HEADER, await header({ id: BOOT, address: 0, data: agent }, io.baudRate));
  await transfer(io, ROM, BOOT, agent);
  await io.sync(word(LPC));
  const check = Uint8Array.of(1, 1, 0, 0, 4, 0, 0, 0, 0x20, 2, 1, 8);
  const result = value(await command(io, LPC, 0xe0, check));
  if (!(result & 1)) throw new Error('设备未通过 8 MiB Flash 校验。');
}

async function readBlock(io, pos, length) {
  const request = new Uint8Array(8);
  put(request, 0, length);
  put(request, 4, 0x800000 + pos);
  const data = await command(io, LPC, 0x21, request);
  if (data.length !== length) throw new Error('Flash 回读长度不符 · ' + hex(pos));
  return data;
}

export function readBootSample(io) {
  return readBlock(io, 0x3100, 240);
}

export async function readFlash(io, progress) {
  const bytes = new Uint8Array(flashSize);
  for (let pos = 0; pos < bytes.length;) {
    const length = Math.min(240, bytes.length - pos);
    try {
      bytes.set(await readBlock(io, pos, length), pos);
    } catch (error) {
      throw new Error(error.message + ' · Flash 0x' + pos.toString(16).padStart(8, '0'), { cause: error.cause ?? error });
    }
    pos += length;
    if (pos % (240 * 256) === 0 || pos === bytes.length) progress(pos / bytes.length);
  }
  return bytes;
}

export async function writePart(io, part, progress) {
  const meta = await header(part);
  await io.sync(word(LPC));
  await command(io, LPC, 0x42, word(part.id));
  await io.sync(word(AGENT));
  await transfer(io, AGENT, HEADER, meta);
  for (let pos = 0; pos < part.data.length; pos += block) {
    const chunk = part.data.subarray(pos, pos + block);
    try {
      await transfer(io, AGENT, part.id, chunk);
    } catch (error) {
      throw new Error(part.role + ' · ' + hex(part.start + pos) + ' · ' + error.message, { cause: error });
    }
    if (io.mac) await new Promise(resolve => setTimeout(resolve, 180));
    progress(pos + chunk.length);
  }
  if (value(await command(io, LPC, 0x44)) !== 0) throw new Error(part.role + ' · 写入状态异常。');
}

export async function restart(io) {
  await io.sync(word(LPC));
  const reply = await command(io, LPC, 0xaa);
  if (new TextDecoder().decode(reply) !== 'ZzZzZzZz') throw new Error('设备未确认重启。');
}
