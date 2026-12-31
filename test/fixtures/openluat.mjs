// Independent EC718 USB device model for browser and Node tests. Accept only
// the vendor's EC718HM destinations and fail on an unexpected wire command.
export function airPort(initial, faults = {}) {
  const flash = initial.slice();
  const trace = { writes: [], resets: 0, capacity: 0, maxWrite: 0, romFrames: 0, macFrames: 0, reads: 0 };
  const word = n => Uint8Array.of(n, n >>> 8, n >>> 16, n >>> 24);
  const get = (b, i = 0) => new DataView(b.buffer, b.byteOffset).getUint32(i, true);
  const require = (ok, msg) => { if (!ok) throw new Error('simulator · ' + msg); };
  const table = Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n & 1 ? 0xedb88320 : 0) ^ (n >>> 1);
    return n;
  });
  function crc(bytes) {
    let c = -1;
    for (const b of bytes) c = table[(c ^ b) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  }
  async function verify(data, expected) {
    const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    require(actual.every((v, i) => v === expected[i]), 'invalid image or header hash');
  }

  let input, synced, ram, head, id, target, bytes, position, index, request, size;
  const HEADER = 0x54494d48, BL = 0x4f424d49;
  const slots = new Map([
    [BL, [0, 0x3000, 0x1d000]],
    [0x444b4249, [0x91000, 0x91000, 0x2bf000]],
    [0x43504249, [0x2d000, 0x2d000, 0x64000]],
    [0x464c5849, [0xb50000, 0x350000, 0x189000]],
  ]);
  const port = Object.assign(new EventTarget(), {
    getInfo: () => ({ usbVendorId: 0x17d1, usbProductId: 1 }),
    connected: true, flash, trace,
    async setSignals(s) { require(s.dataTerminalReady, 'DTR'); },
    async open({ baudRate }) {
      require(baudRate === (faults.baudRate ?? 921600) && !this.readable, 'port setup');
      this.readable = new ReadableStream({ start(controller) { input = controller; } });
      this.writable = new WritableStream({ write });
      ram = false;
      id = BL;
      head = true;
      synced = false;
      position = index = 0;
    },
    async close() {
      require(!this.readable.locked && !this.writable.locked, 'stream lock leaked');
      this.readable = this.writable = null;
    },
  });

  async function finish() {
    require(position === bytes.length || position % 65536 === 0, 'incomplete block');
    if (head) {
      require(bytes.length === 272 && get(bytes, 4) === HEADER && get(bytes, 64) === id, 'image type');
      const h = bytes.slice();
      h.fill(0, 32, 64);
      await verify(h, bytes.subarray(32));
      const [addr, offset, length] = ram ? slots.get(id) : [0, 0, 50788];
      require(get(h, 68) === addr && get(h, 76) === length && get(h, 24) === (ram ? 0 : 1), 'destination');
      require(h[20] === 0xee && (h[22] + 256 * h[23]) === (ram ? 0 : 0x8000 + (faults.baudRate ?? 921600) / 100), 'control');
      target = { offset, length, hash: bytes.slice(96, 128) };
      head = false;
      bytes = new Uint8Array(length);
      position = 0;
    } else if (position === bytes.length) {
      await verify(bytes, target.hash);
      if (!ram) ram = true;
      else {
        flash.set(bytes, target.offset);
        trace.writes.push([target.offset, target.length]);
        if (faults.mismatch) flash[target.offset] ^= 1;
        if (faults.protected) flash[0x6d4004] ^= 1;
      }
    }
    index = 0;
  }

  async function write(chunk) {
    trace.maxWrite = Math.max(trace.maxWrite, chunk.length);
    if (!request && chunk.length === 4) {
      const token = get(chunk);
      require([0x2b02d300, 0x2b02d3aa, 0x2b02d3cd].includes(token), 'sync');
      if (!synced) {
        synced = token;
        return;
      }
      require(synced === token, 'sync counter');
      synced = false;
      input.enqueue(token === 0x2b02d300 && !faults.noStatus ? Uint8Array.of(...chunk, 0) : chunk);
      return;
    }
    if (!request) {
      const n = get(chunk, 4) & 0xffffff;
      request = new Uint8Array(n + (ram || chunk[0] === 0x32 ? 12 : 8));
      size = 0;
    }
    request.set(chunk, size);
    size += chunk.length;
    if (size < request.length) return;
    const frame = request;
    request = undefined;
    const [cmd, seq, family, complement] = frame;
    const lpc = family === 0x4c;
    require((family ^ complement) === 255 && (lpc || family === 0xcd), 'protocol');
    const body = frame.subarray(8, ram || cmd === 0x32 ? -4 : undefined);
    const end = body.length + 8;
    if (ram) {
      const raw = frame.slice(0, end);
      raw[7] = 0;
      require(get(frame, end) === crc(raw), 'request CRC32');
      let c = 0;
      for (let i = 0; i < 24; i++) c = ((c ^ (raw[4 + (i >> 3)] >> (i % 8))) & 1 ? 0x8c : 0) ^ (c >>> 1);
      require(c === frame[7], 'request CRC8');
    } else if (cmd === 0x32) {
      require(get(frame, end) === frame.subarray(0, end).reduce((n, v) => n + v, 0), 'ROM sum');
      trace.romFrames++;
    }
    const withCrc = ram;
    let data = new Uint8Array();
    if (lpc) {
      require(ram, 'no agent');
      if (cmd === 0xe0) {
        require(body.join() === '1,1,0,0,4,0,0,0,32,2,1,8', 'capacity query');
        trace.capacity++;
        data = word(faults.small ? 0 : 1);
      } else if (cmd === 0x21) {
        const count = get(body), offset = get(body, 4) - 0x800000;
        require(trace.capacity && count <= 240 && offset >= 0 && offset + count <= flash.length, 'read bounds');
        trace.reads++;
        if (trace.reads === faults.lostRead) {
          port.connected = false;
          input.error(new DOMException('The device has been lost.', 'NetworkError'));
          return;
        }
        data = flash.subarray(offset, offset + count);
      } else if (cmd === 0x42) {
        id = get(body);
        require(trace.reads && slots.has(id), 'unexpected burn');
        trace.prepared = (trace.prepared || 0) + 1;
        head = true;
        position = 0;
      } else if (cmd === 0x44) {
        require(position === target.length, 'incomplete image');
        data = word(faults.status ? 1 : 0);
      } else if (cmd === 0xaa) {
        trace.resets++;
        data = new TextEncoder().encode(faults.reset ? 'wrong' : 'ZzZzZzZz');
      } else throw new Error('unexpected LPC command ' + cmd);
    } else if (cmd === 0x20) {
      data = Uint8Array.of(0, 0, 3, faults.rom ? 2 : 3, 1, 0, 0, 0, 1, 32, 36, 32);
    } else if (cmd === 0x21) data = word(head ? HEADER : id);
    else if (cmd === 0x22) {
      if (head) bytes = new Uint8Array(272);
    } else if (cmd === 0x31) {
      data = word(faults.oversize ? get(body) + 1 : get(body));
    } else if (cmd === 0x32) {
      require(seq === index, 'sequence');
      if (ram && frame.length <= 64) trace.macFrames++;
      if (ram && !head && faults.drop) {
        input.close();
        return;
      }
      index = (index + 1) & 255;
      bytes.set(body, position);
      position += body.length;
    } else if (cmd === 0x3a) await finish();
    else throw new Error('unexpected download command ' + cmd);

    const out = new Uint8Array(6 + data.length + (withCrc ? 4 : 0));
    out.set([cmd, cmd === 0x32 ? index : seq, family, complement, 0, data.length]);
    out.set(data, 6);
    if (withCrc) out.set(word(crc(out.subarray(0, -4))), out.length - 4);
    if (faults.crc && cmd === 0xe0) out[out.length - 1] ^= 1;
    if (faults.badAck && withCrc && cmd === 0x32 && !head) out.set([0, 0x33, 4, 0xeb, 1, 4]);
    if (faults.fragment && (!lpc || trace.reads % 1024 === 0)) {
      input.enqueue(out.slice(0, 2));
      input.enqueue(out.slice(2, 5));
      input.enqueue(out.slice(5));
    } else input.enqueue(out);
  }

  return port;
}

// Minimal descriptor-level double of the 19D1:0001 composite runtime device.
export function airUsb(statusText, fault = '') {
  const events = [];
  const commands = [];
  let modelSent = false;
  const interfaces = [];
  for (const n of [2, 4, 6]) {
    const endpoint = direction => ({ type: 'bulk', direction, packetSize: 64, endpointNumber: n + 1 });
    interfaces.push({ interfaceNumber: n, alternate: {
      interfaceClass: fault === 'descriptor' && n === 2 ? 0xff : 2, interfaceSubclass: 2, interfaceProtocol: 1,
    } }, { interfaceNumber: n + 1, alternate: {
      interfaceClass: 10, endpoints: [endpoint('in'), endpoint('out')],
    } });
  }
  const device = {
    vendorId: 0x19d1, productId: 1,
    opened: false,
    async open() { events.push('open'); this.opened = true; },
    async close() { events.push('close'); this.opened = false; },
    async selectConfiguration(n) { if (n !== 1) throw Error('wrong configuration'); this.configuration = { interfaces }; },
    async claimInterface(n) {
      if (n === 4 || n === 5) throw Error('wrong interface');
      if (fault === 'claimed') throw Error('interface busy');
      events.push(n);
    },
    async controlTransferOut({ index, request, value }, data) {
      if (![2, 6].includes(index) ||
          !(request === 0x20 && data.join() === '0,194,1,0,0,0,8' || request === 0x22 && value === 3)) {
        throw Error('line coding');
      }
      return { status: 'ok', bytesWritten: data?.length ?? 0 };
    },
    async transferIn(endpoint) {
      if (endpoint === 3) {
        if (commands.at(-1)?.join() !== '126,0,0,126') throw Error('missing model query');
        if (modelSent) return new Promise(() => {});
        modelSent = true;
        const hw = new TextEncoder().encode('+HW: %s\0\x0d\0\0\0Air780EHV_A11\0\0\0');
        const bytes = Uint8Array.of(126, 20, 30, 0, 0, 0, 0, 0, 0, 76, 106, 210, 8, ...hw, 126);
        if (fault === 'model') bytes[bytes.length - 5] ^= 1;
        return { status: 'ok', data: new DataView(bytes.buffer) };
      }
      if (endpoint !== 7) throw Error('unexpected input');
      const bytes = new TextEncoder().encode(statusText);
      return { status: 'ok', data: new DataView(bytes.buffer) };
    },
    async transferOut(endpoint, bytes) {
      if (endpoint !== 3) throw Error('unexpected output');
      if (bytes.join() === '126,0,0,126') modelSent = false;
      commands.push(Array.from(bytes));
      return { status: 'ok', bytesWritten: fault === 'short' ? 0 : bytes.length };
    },
  };
  return {
    device, events, commands,
    async requestDevice({ filters }) {
      if (filters[0]?.vendorId !== 0x19d1 || filters[0]?.productId !== 1) throw Error('filter');
      return device;
    },
    async getDevices() { return fault === 'multiple' ? [device, { ...device }] : [device]; },
  };
}
