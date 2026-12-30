// Only the XiaoTai runtime composite device. The ROM download port always
// goes through Web Serial and the same read-only device checks as Windows.
import { checkRuntime, enterBoot, macHost, runtimePorts } from './transport.mjs';
import { supportsRuntime } from './firmware.mjs';

const target = { vendorId: 0x19d1, productId: 1 };

export function canDirectUsb(nav = navigator) {
  return macHost(nav) && Boolean(nav.serial && nav.usb?.requestDevice && nav.usb.getDevices);
}

function cdcPair(configuration, index) {
  const alternate = number => configuration.interfaces.find(i => i.interfaceNumber === number)?.alternate;
  const control = alternate(index);
  const data = alternate(index + 1);
  if (control?.interfaceClass !== 2 || control.interfaceSubclass !== 2 || control.interfaceProtocol !== 1 ||
      data?.interfaceClass !== 10) throw new Error('未找到合宙运行口，请使用手动下载模式。');
  const bulk = data.endpoints.filter(e => e.type === 'bulk' && e.packetSize && e.endpointNumber);
  const input = bulk.find(e => e.direction === 'in');
  const output = bulk.find(e => e.direction === 'out');
  if (bulk.length !== 2 || !input || !output) throw new Error('合宙 USB 数据端点不匹配。');
  return { input, output };
}

// MI_06 only reads status. MI_02 must return the expected model before reset.
// Do not claim the network or AT function, or guess an interface by endpoint order.
function runtimePort(device, index) {
  let baud;
  return {
    getInfo: () => ({ usbVendorId: device.vendorId, usbProductId: device.productId }),
    async open({ baudRate }) {
      if (device.opened) throw new Error('USB 设备已在使用。');
      baud = baudRate;
      await device.open();
      try {
        if (!device.configuration) await device.selectConfiguration(1);
        const { input, output } = cdcPair(device.configuration, index);
        await device.claimInterface(index);
        await device.claimInterface(index + 1);
        this.readable = new ReadableStream({
          async pull(controller) {
            if (index !== 6 && index !== 2) throw new Error('运行口不匹配。');
            const { status, data } = await device.transferIn(input.endpointNumber, input.packetSize);
            if (status !== 'ok' || !data) throw new Error('用户口读取失败。');
            if (data.byteLength) controller.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          },
        }, { highWaterMark: 0 });
        this.writable = new WritableStream({
          async write(bytes) {
            if (index !== 2) throw new Error('日志口不匹配。');
            const result = await device.transferOut(output.endpointNumber, bytes);
            if (result.status !== 'ok' || result.bytesWritten !== bytes.length) throw new Error('日志口发送失败。');
          },
        });
      } catch (error) {
        await this.close().catch(() => {});
        throw error;
      }
    },
    async setSignals({ dataTerminalReady, requestToSend }) {
      const setup = { requestType: 'class', recipient: 'interface', index };
      const coding = Uint8Array.of(0, 0, 0, 0, 0, 0, 8);
      new DataView(coding.buffer).setUint32(0, baud, true);
      const result = await device.controlTransferOut({ ...setup, request: 0x20, value: 0 }, coding);
      if (result.status !== 'ok' || result.bytesWritten !== 7) throw new Error('USB 设定波特率失败。');
      const flags = Number(dataTerminalReady) | (Number(requestToSend) << 1);
      const signals = await device.controlTransferOut({ ...setup, request: 0x22, value: flags });
      if (signals.status !== 'ok') throw new Error('USB 设定控制线失败。');
    },
    async close() {
      if (device.opened) await device.close();
    },
  };
}

export async function grantedMacDevice(nav = navigator) {
  if (!canDirectUsb(nav)) return null;
  const devices = (await nav.usb.getDevices()).filter(d =>
    d.vendorId === target.vendorId && d.productId === target.productId);
  if (devices.length > 1) throw new Error('请只连接一块合宙目标板。');
  return devices[0] ?? null;
}

async function readMacRuntime(signal, nav, granted) {
  if (!canDirectUsb(nav)) throw new Error('请使用运行串口或手动下载模式。');
  const device = granted ?? await grantedMacDevice(nav) ?? await nav.usb.requestDevice({ filters: [target] });
  const unique = async () => {
    if (await grantedMacDevice(nav) !== device) throw new Error('请只连接一块合宙目标板。');
    signal.throwIfAborted();
  };
  await unique();
  const current = await checkRuntime(runtimePort(device, 6), signal);
  return { current, device, unique };
}

// A Mac without an MI_06 serial entry can verify startup over the same
// read-only USB interface. This path must never request a second reboot.
export async function checkMacUsb(signal, nav = navigator) {
  return (await readMacRuntime(signal, nav)).current;
}

export async function switchMacUsb(signal, nav = navigator, granted) {
  const { current, device, unique } = await readMacRuntime(signal, nav, granted);
  if (!supportsRuntime(current)) throw new Error('当前应用不在可更新版本内。');
  const recheck = async () => {
    await runtimePorts(nav.serial);
    await unique();
  };
  await recheck();
  await enterBoot(runtimePort(device, 2), signal, recheck);
  return current;
}
