import { LocalizedError } from './i18n.mjs';
import { AT_PRODUCT, AT_VENDOR, isLierdaMac } from './lierda-serial.mjs';

export function canUseLierdaMacUsb(nav = globalThis.navigator) {
  return isLierdaMac(nav) && Boolean(nav.serial && nav.usb?.requestDevice && nav.usb.getDevices);
}

// 3505:0003 is composite. Only FF/00/03 is Mobile AT. Diagnostics, UART
// and the network function also expose endpoints on this device.
function mobileAtInterface(configuration) {
  const matches = configuration.interfaces.filter(({ alternate: alt }) =>
    alt.interfaceClass === 0xff && alt.interfaceSubclass === 0 && alt.interfaceProtocol === 3);
  if (matches.length !== 1) return null;
  const { interfaceNumber, alternate } = matches[0];
  const bulk = alternate.endpoints.filter(endpoint => endpoint.type === 'bulk');
  const input = bulk.find(endpoint => endpoint.direction === 'in');
  const output = bulk.find(endpoint => endpoint.direction === 'out');
  return bulk.length === 2 && input && output ? { interfaceNumber, input, output } : null;
}

// Adapt just the runtime AT interface to the existing AT/ATI validation,
// single reboot command and timeouts. QDLoader still uses Web Serial.
export async function requestLierdaMacAtPort(nav = globalThis.navigator) {
  const unavailable = cause => new LocalizedError('无法访问利尔达 USB AT 接口。请关闭占用设备的程序，或手动进入下载模式后选择 QDLoader。', { cause });
  if (!canUseLierdaMacUsb(nav)) throw unavailable();
  const { usb } = nav;
  const device = await usb.requestDevice({ filters: [{ vendorId: AT_VENDOR, productId: AT_PRODUCT }] });
  if (device.vendorId !== AT_VENDOR || device.productId !== AT_PRODUCT || device.opened) throw unavailable();
  const usbDisconnected = async () => !(await usb.getDevices()).includes(device);
  const removed = error => error.name === 'NotFoundError' && !device.opened;
  return {
    getInfo: () => ({ usbVendorId: device.vendorId, usbProductId: device.productId }),
    usbDisconnected,
    async open({ baudRate }) {
      if (device.opened) throw unavailable();
      let opened = false;
      try {
        await device.open();
        opened = true;
        if (!device.configuration) {
          if (device.configurations.length !== 1) throw unavailable();
          await device.selectConfiguration(device.configurations[0].configurationValue);
        }
        const at = mobileAtInterface(device.configuration);
        if (!at) throw unavailable();
        const { interfaceNumber, input, output } = at;
        await device.claimInterface(interfaceNumber);
        // ACM line coding (8N1), then DTR/RTS. Some versions stall optional
        // class requests. Only the actual AT and ATI replies establish identity.
        const setup = { requestType: 'class', recipient: 'interface', index: interfaceNumber };
        const line = new Uint8Array(7);
        new DataView(line.buffer).setUint32(0, baudRate, true);
        line[6] = 8;
        await device.controlTransferOut({ ...setup, request: 0x20, value: 0 }, line);
        await device.controlTransferOut({ ...setup, request: 0x22, value: 3 });
        this.readable = new ReadableStream({
          async pull(controller) {
            let result;
            try {
              result = await device.transferIn(input.endpointNumber, input.packetSize);
            } catch (error) {
              // Chromium can report removal before the reboot's final OK.
              if (removed(error)) return controller.close();
              throw error;
            }
            const { status, data } = result;
            if (status !== 'ok' || !data) throw unavailable();
            controller.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          },
        });
        this.writable = new WritableStream({
          async write(bytes) {
            const result = await device.transferOut(output.endpointNumber, bytes)
              .catch(error => { throw unavailable(error); });
            if (result.status !== 'ok' || result.bytesWritten !== bytes.length) throw unavailable();
          },
        });
      } catch (error) {
        if (opened) await this.close();
        throw unavailable(error);
      }
    },
    async close() {
      // close() cancels pending transfers and releases claimed interfaces.
      if (device.opened) {
        try {
          await device.close();
        } catch (error) {
          if (!removed(error)) throw error;
        }
      }
      this.readable = this.writable = null;
    },
  };
}
