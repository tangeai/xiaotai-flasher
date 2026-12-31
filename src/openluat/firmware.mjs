import { downloadFirmware, loadBoardCatalog } from '../catalog.mjs';

// Catalog entries control publication and recommendation, never write addresses
// or device compatibility. Only reviewed packages can target this board.
export const board = 'Air780EHV_A11 V1.4';
export const slug = 'openluat-air780ehv';
const packages = [{
  version: '0.1.0',
  bytes: 5019528,
  sha256: 'b897fe8eeac732303f211ba67b34198f4aa5ded831bb38f75131ce488a158b24',
  appHash: '57e32a1f9f9bf0a0904f0241f199e705469e6a9571874ec75f38487e17a13001',
  socBytes: 2376319,
  socHash: '9ed10d0788c5585de3e2193b55c6c56e3784ce26ed3ffec492eb43180993ea80',
}];
export const flashSize = 0x800000;
export const abi = 0xd4efc6c4;
export const appStart = 0x350000;
const appEnd = 0x4d9000;
const images = [
  // role, physical offset, exclusive end, protocol image ID, wire address
  ['BL', 0x003000, 0x020000, 0x4f424d49, 0],
  ['AP', 0x091000, appStart, 0x444b4249, 0x091000],
  ['CP', 0x02d000, 0x091000, 0x43504249, 0x02d000],
  // The native XTP1 application uses the official flash script (FlexFile) route.
  ['APP', appStart, appEnd, 0x464c5849, 0xb50000],
];
const installedApps = new Map([
  ['d1e0d36eb28ffb3d661e66837d54eef89daab876a066bf197f4859ad2cb013ae', '0.8.7'],
  ...packages.map(pkg => [pkg.appHash, pkg.version]),
]);

export const supportsRuntime = version => [...installedApps.values()].includes(version);

// SHA-256 of BL || CP || AP (physical order, no boot metadata or user data).
const stock = new Map([
  ['2590f31a5193f954720ba7202ed66173c0a6299825d35e246957c6deef4b0593', 'V2032_1'],
  ['b31f7fdb083e76dc731ed4630396aa790edbd688ed357dc8d7883ad3a7a01c0c', 'V2054_1'],
  ['0bf8cf7462089da33b58aae7d6fdd8aca18761e8b5d48597e4a7fd8b3e4edcd3', 'V2060_1'],
]);
const nativeBase = '91dad33717fc9064b16a0beb4564865bd2d713a723a54f252b409015bf60f27b';

export async function digest(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function sha(bytes) {
  return Array.from(await digest(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// 240 bytes at 0x3100 on the native, V2032_1, V2054_1 and V2060_1 BL.
// Reject foreign EC718 boards before reading any private partitions. This
// short filter never authorizes writing. identifyFlash checks the full images.
const bootSamples = new Set([
  'a9e3a443bef5f260aae20351283a3f3c397a856fae0c2d18fc4ed24a15b4fec5',
  'b4aaf8996fc66109a0013bed4f239bb41855f60d61405e1f57130b52c511cb79',
  'ff4c438c88268b630b55955ebdf23b7f32adbee15c1e6af0f95b9e3a36382e72',
  '788a3edc9d1ad3e9a76348848ecf313f4618e34c10eb7d7a5409143c8f9de113',
]);

export async function checkBootSample(bytes) {
  if (!bootSamples.has(await sha(bytes))) {
    throw new Error('启动程序不在 Air780EHV 兼容清单内。已停止，未写入 Flash。');
  }
}

async function asset(name, length, hash, signal) {
  const response = await fetch(new URL('openluat/' + name, document.baseURI), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), redirect: 'error',
  });
  if (!response.ok) throw new Error(name + ' · HTTP ' + response.status);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length !== length || await sha(data) !== hash) throw new Error(name + ' · 文件长度或 SHA-256 校验失败。');
  return data;
}

export function loadAgentBytes(signal) {
  return asset('ec718m-usb.bin', 50788, '0db9e8f3462140c7c368723aa144b976ac033ae45fc6d37db5d959b1c9238019', signal);
}

export async function loadReleases(signal) {
  const url = new URL('boards-source.json', document.baseURI);
  const { boards } = await loadBoardCatalog(url, signal, { openluat: true });
  const target = boards.find(entry => entry.slug === slug);
  if (!target) return [];
  if (target.platform !== 'openluat' || target.chip !== 'EC718HM' || target.flashBytes !== flashSize) {
    throw new Error('合宙板型或 Flash 容量配置不符。');
  }
  return target.versions.flatMap(release => {
    const pkg = packages.find(p => p.version === release.version && p.sha256 === release.sha256.toLowerCase());
    const filename = 'v' + release.version + '-' + slug + '.binpkg';
    const path = new URL(release.bin_url).pathname;
    if (!pkg || release.byte_length !== pkg.bytes ||
        ![filename, filename.replace('-', '_')].some(name => path.endsWith('/firmware/' + name)) ||
        (release.prerelease !== undefined && typeof release.prerelease !== 'boolean')) return [];
    return [{ ...release, filename }];
  });
}

export function rangesFor(mode) {
  if (mode !== 'update' && mode !== 'install') throw new Error('无法确认烧录范围。');
  return images.filter(([role]) => mode === 'install' || role === 'APP')
    .map(([role, start, end]) => ({ role, start, end }));
}

export async function validateLocal(file) {
  const extension = file?.name?.match(/^.+\.(binpkg|soc|img)$/i)?.[1].toLowerCase();
  const sizes = { binpkg: 'bytes', soc: 'socBytes', img: null };
  const hashes = { binpkg: 'sha256', soc: 'socHash', img: 'appHash' };
  const candidates = extension && packages.filter(pkg =>
    file.size === (extension === 'img' ? appEnd - appStart : pkg[sizes[extension]]));
  if (!candidates?.length || typeof file.arrayBuffer !== 'function') {
    throw new Error('请选择本板原版 BINPKG、SOC 或 APP IMG。');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = await sha(bytes);
  const pkg = candidates.find(p => p[hashes[extension]] === hash);
  if (!pkg || bytes.length !== file.size) throw new Error('本地固件与已验证的发行包不一致，已停止。');
  return { extension, bytes, pkg };
}

// A SOC is a 7z archive. Its exact hash must map to the same reviewed BINPKG.
// A local BINPKG or APP works even when the online catalog is unavailable.
export async function prepareInput({ file, release, releases, mode }, signal) {
  const plan = rangesFor(mode);
  const local = file && await validateLocal(file);
  let input = file;
  if (!local || local.extension === 'soc') {
    if (local) release = releases?.find(r => r.version === local.pkg.version);
    if (!release) throw new Error('缺少对应的在线完整包，请解压 SOC 后选择 airbase.binpkg。');
    const { data, size } = await downloadFirmware(release, release.byte_length, signal);
    if (size !== release.byte_length) throw new Error('下载固件的文件大小与发布信息不一致。');
    input = new File([data], release.filename);
  }
  const verified = input === file ? local : await validateLocal(input);
  const { version } = verified.pkg;
  if (version !== (local?.pkg ?? release).version) throw new Error('固件版本与所选发行包不一致。');
  await partsFor(plan, verified);
  signal.throwIfAborted();
  return { input, version, name: file?.name ?? release.filename };
}

async function parseParts(pkg, profile) {
  const view = new DataView(pkg.buffer);
  // Each descriptor in this pinned BINPKG occupies 364 bytes.
  let offset = 0x1d8;
  const parts = [];
  for (const [role, start, end, id, address] of images) {
    const size = end - start;
    if (view.getUint32(offset + 64, true) !== 0x800000 + start ||
        view.getUint32(offset + 72, true) !== offset || view.getUint32(offset + 76, true) !== size) {
      throw new Error(role + ' · 固件分区不符。');
    }
    offset += 364;
    const data = pkg.subarray(offset, offset + size);
    parts.push({ role, start, end, id, address, data });
    offset += size;
  }
  if (offset !== pkg.length || await sha(parts[3].data) !== profile.appHash) {
    throw new Error('应用与固件版本不符。');
  }
  return parts;
}

export async function selectParts(file, mode) {
  return partsFor(rangesFor(mode), await validateLocal(file));
}

async function partsFor(plan, { extension, bytes, pkg }) {
  if (extension === 'soc') throw new Error('请先核对 SOC 对应的完整固件。');
  if (extension === 'img') {
    if (plan.length !== 1 || plan[0].role !== 'APP') throw new Error('首次安装需要完整固件，无法单独写入 APP。');
    const [, , , id, address] = images[3];
    return [{ ...plan[0], id, address, data: bytes }];
  }
  const parts = await parseParts(bytes, pkg);
  return parts.filter(part => plan.some(p => p.role === part.role));
}

export async function identifyFlash(bytes) {
  if (bytes.length !== flashSize) throw new Error('合宙设备需要 8 MiB 内部 Flash。');
  const baseHash = end => {
    const data = new Uint8Array(0x1d000 + end - 0x2d000);
    data.set(bytes.subarray(0x3000, 0x20000));
    data.set(bytes.subarray(0x2d000, end), 0x1d000);
    return sha(data);
  };
  if (await baseHash(appStart) === nativeBase) {
    const app = bytes.subarray(appStart, appEnd);
    const installed = installedApps.get(await sha(app));
    if (!installed || new DataView(app.buffer, app.byteOffset).getUint32(20, true) !== abi) {
      throw new Error('已识别小钛底包，但当前应用版本或完整性不符。已禁止整包覆盖。');
    }
    return { mode: 'update', installed, label: '小钛 0.7.0 · APP v' + installed };
  }
  const build = stock.get(await baseHash(0x52e000));
  if (build) return { mode: 'install', label: 'LuatOS Air780EHV ' + build };
  throw new Error('底包不在 Air780EHV 兼容清单内。已停止，未写入 Flash。');
}

export function verifyFlash(before, after, parts, mode) {
  const preserved = (start, end) => before.subarray(start, end).every((b, i) => after[start + i] === b);
  if (after.length !== flashSize || !preserved(appEnd, flashSize) ||
      (mode === 'update' ? !preserved(0, appStart) : !preserved(0x20000, 0x2d000))) {
    throw new Error('保留分区回读不一致。请保存日志和原始备份。');
  }
  for (const { role, start, data } of parts) {
    if (!data.every((byte, i) => byte === after[start + i])) {
      throw new Error(role + ' · 写入后逐字节回读失败。');
    }
  }
}
