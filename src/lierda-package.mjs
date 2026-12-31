import { LocalizedError, localizedMessage } from './i18n.mjs';
import { lierdaBoards, lierdaPackageSizeLimit } from './lierda-boards.mjs';
import { readPmApplicationModel } from './lierda-pm-identity.mjs';

const flashBase = 0x00800000;
const flashSize = 0x00400000;
const packageHeaderLength = 52;
const metadataRecordLength = 140;
const imageHeaderLength = 364;
const packageMagic = Uint8Array.of(0x31, 0x31, 0x31, 0, 0, 0, 0, 0, 0x62, 0x70, 0x6b, 0x67);
const decoder = new TextDecoder('utf-8', { fatal: true });

export const lierdaFingerprintLength = 240;
// Both bootloaders start at 0x3000. Probe past the shared first 240 bytes.
export const lierdaBootFingerprintAddress = 0x3100;

const ec718pmBaseImages = [
  { role: 'BL', name: 'ap_bootloader', id: 0x4f424d49, address: 0x003000,
    capacity: 0x016000, digest: 'f9793d31c60b687f3190d86317ad5fac81c1153e96dd9314360911ded9e1c648',
    sampleSha: '8984343af1cf62774c257cff67d7dd965753343b3c0bf7b457fe545b2593d963' },
  { role: 'AP', name: 'ap_lierda_app', id: 0x444b4249, address: 0x0be000,
    capacity: 0x1d0000, digest: '915ad4beab9042c1e8d22cf3f1db06f185d060b14dbe0f564e81586d454af265',
    sampleSha: 'e844e093c61cee8c5e1d0e9eee0a907d3aa1ba12d1e9419417e50b8b698d5f2b' },
  { role: 'CP', name: 'cp-demo-flash', id: 0x43504249, address: 0x01e000,
    capacity: 0x0a0000, digest: 'c46d3797baed7fe01d70be77c16b0af79ee94a958fb815a3e8150b0864eca6d5',
    sampleSha: '005119e883e823c20e06b94aad883bd59202f3a00f16ace5821b5ae8386f4ddc' },
];
// F9D_D OpenKit 1.7.0 (59f1250c).
const ec718hmBaseImages = [
  { role: 'BL', name: 'ap_bootloader', id: 0x4f424d49, address: 0x003000,
    capacity: 0x020000, digest: '6743229009df330455c6bb9ecd3cf6324c386ee8b733d0d557cb08ab1e3385d1',
    sampleSha: '87ee2d2b52216763d21d24aea181ae4bc20bec8681e1c3464f3c1c00c77f21dd' },
  { role: 'AP', name: 'ap_lierda_app', id: 0x444b4249, address: 0x0cd000,
    capacity: 0x1dc000, digest: '9292a1d1b7c33168dab10bc0bb66c27dd53a1204889a2feaf325cc31e20eecb1',
    sampleSha: '421b0d5cb8f195e98262f1efc537e64b5428e7a01c572fda8e0d9106e6cf3729' },
  { role: 'CP', name: 'cp-demo-flash', id: 0x43504249, address: 0x02d000,
    capacity: 0x0a0000, digest: '64e88a6b97954749403c4b1a6fed765552a67e033f1cc9e6ee883914aef7ba2b',
    sampleSha: '53bd8180c6ab918866c835f63c626a33ded3559fe6ac2a8fd90c660aa058bba7' },
];
const liteApplication = Object.freeze({
  name: 'TiRTC_lite_NT26F6D0', aliases: ['TiRTC_Lite_AI_NT26F6D0'],
  address: 0x2a6000, capacity: 0x0cb000, fsStart: 0x371000, fsSize: 0x73000,
});
const pmLargeLayout = Object.freeze({
  address: 0x2a6000, capacity: 0x116000, fsStart: 0x3bc000, fsSize: 0x28000,
});

// Factory EC718PM erallum with the live BL/AP headers and fuse mirror excluded.
// The base-image digests above and live readback in lierda.mjs validate this choice.
export const lierdaEraseRanges = Object.freeze([
  Object.freeze({ start: 0x003000, end: 0x019000 }),
  Object.freeze({ start: 0x01e000, end: 0x3f1000 }),
  Object.freeze({ start: 0x3fe000, end: flashSize }),
]);
export const lierdaPreservedRanges = Object.freeze([
  Object.freeze({ start: 0, end: 0x003000 }),
  Object.freeze({ start: 0x019000, end: 0x01e000 }),
  Object.freeze({ start: 0x3f1000, end: 0x3fe000 }),
]);
export { flashBase, flashSize };

const ec718pm = Object.freeze({
  model: 'lite',
  boardLabel: 'NT26F6D0 Lite (F6D_D)',
  chip: 'EC718PM',
  product: 'EC718PM_PRD',
  size: flashSize,
  baseImages: ec718pmBaseImages,
  app: liteApplication,
  eraseRanges: lierdaEraseRanges,
  preservedRanges: lierdaPreservedRanges,
  applicationOnly: false,
});
const pmLiteLarge = Object.freeze({
  ...ec718pm, app: Object.freeze({ ...liteApplication, ...pmLargeLayout }),
});

// The F6D_D base shipped on 2026-12-07 relocates APP by shrinking AP.
// Its first BL and CP samples match OpenKit, but their full images differ.
const pmLiteRelocated = Object.freeze({
  ...ec718pm,
  baseImages: [
    { ...ec718pmBaseImages[0], digest: 'f87ed9e375617e65852472c1e59e24adaafb9add621aac8c6bc9f34eedeabc46' },
    { ...ec718pmBaseImages[1], capacity: 0x1bc000,
      digest: '1c8994588966deafb3051cfe1b05744c68b30e924fbd65f7d06a254526c7e602',
      sampleSha: '446e95c0cb25ce66d2c6f699998aa444faa16cffef7cf195841821962f4a68e9' },
    { ...ec718pmBaseImages[2], digest: 'b05bf21880c028fd1d2fb36b2fbc7fb9200a8b525873aca581adbc151c4cd753' },
  ],
  app: Object.freeze({ ...liteApplication, address: 0x292000, fsStart: 0x35d000, fsSize: 0x87000 }),
  eraseRanges: lierdaEraseRanges.slice(0, 2),
  preservedRanges: [lierdaPreservedRanges[0], lierdaPreservedRanges[1], { start: 0x3f1000, end: flashSize }],
});

function hmProfile(sdkVersion, baseImages, address, fsStart, fsSize, modempkg) {
  const size = 0x800000;
  const app = Object.freeze({ name: 'TiRTC_pro_NT26F9D0', address, capacity: fsStart - address, fsStart, fsSize });
  return Object.freeze({
    model: 'pro-f9',
    sdkVersion,
    ...(modempkg && { modempkg }),
    boardLabel: modempkg ? 'NT26F9D0 (' + modempkg + ')' : 'NT26F9D0 Pro (F9D_D)',
    chip: 'EC718HM',
    product: 'EC718HM_PRD',
    size,
    baseImages,
    app,
    eraseRanges: [{ start: address, end: fsStart }],
    preservedRanges: [{ start: 0, end: address }, { start: fsStart, end: size }],
    applicationOnly: true,
  });
}
const hm170 = hmProfile('1.7.0', ec718hmBaseImages, 0x2c1000, 0x575000, 0x262000);
// F9D_D 1.7.1 shares CP and the short BL sample with 1.7.0.
const hm171 = hmProfile('1.7.1', [
  { ...ec718hmBaseImages[0], digest: 'c56c680fff74f274324e1ff17b0ce236be254bd684971c67ae0f694fb47caf55' },
  { ...ec718hmBaseImages[1], capacity: 0x1c8000,
    digest: '7408bf96a569e6cb7b6854e547529beff065d5b56e950dc4cdf91e3859ddadae',
    sampleSha: '26d07457145adb4e006dbe2eda0b0f5b12136d20d2df3a108a4389ae3747d015' },
  ec718hmBaseImages[2],
], 0x2ad000, 0x561000, 0x276000);

// A BL/AP fingerprint identifies the PM base revision or the HM SDK.
const bootProfiles = [ec718pm, pmLiteRelocated, hm170, hm171];

// Two 4 KiB sectors, each holding a 272-byte USB image header padded with FF.
// The BL and AP headers use controls=4, baud=0 and the full image hashes above.
// The 1.7.1 result also matches a physical NT26F9D0 backup byte for byte.
const hmBootHeadersSha256 = new Map([
  [hm170, 'c29828aacd164ddfa97156ffc79ff96af92ba3a510426b68b5aa455a597d6856'],
  [hm171, '81b66e2963add60971f6349d15175a256cdbf1854596248cb5648fe0137c4820'],
]);

// Only macOS sessions opt into additional factory bases and adjustable HM layouts.
const hmFsEnd = 0x7d7000;

// Source only. NT26F9D0 A/B have a shorter CP than D. All three share the
// same fuse, factory backup, calibration and platform-info boundaries.
function hmFactoryBase(modempkg, sdkVersion, { bl, ap, sample, pages }) {
  const isA = modempkg === 'F9D_A';
  const images = [
    { ...ec718hmBaseImages[0], digest: bl, sampleSha: sdkVersion === '1.6.0'
      ? 'cefd22f2b90691a52142c7c68849de3933f5cc98932380186fa527fe2f8ee6ca' : ec718hmBaseImages[0].sampleSha },
    { ...ec718hmBaseImages[1], address: 0x091000, capacity: isA ? 0x1c8000 : 0x1f4000,
      digest: ap, sampleSha: sample },
    { ...ec718hmBaseImages[2], capacity: 0x064000,
      digest: 'a613e4ed7bfe17ef52d5ddd97e763af40b5ee87436e27dde4995900068001797',
      sampleSha: '17223770f3c06cafb0c1a01cddcbda669e807c4843346c27994b024d30c31f5c' },
  ];
  // The hibernation area occupies 96 KiB after AP.
  const address = images[1].address + images[1].capacity + 0x18000;
  const fsStart = isA ? 0x525000 : 0x551000;
  const profile = hmProfile(sdkVersion, images, address, fsStart, hmFsEnd - fsStart, modempkg);
  hmBootHeadersSha256.set(profile, pages);
  return profile;
}

const macDeviceBases = [
  ...bootProfiles,
  // Factory F9D_A_V0101 and the public OpenKit releases have distinct images.
  hmFactoryBase('F9D_A', '1.7.0', {
    bl: '475ca859ed4a0387171f4303b40674eaab133d48732f80a97004e3b7ae0061f1',
    ap: '5e082463ed766bae73148740b6031f324aedeb6f6f5f4728a3b949c6ed09c1ea',
    sample: '0da95ffec810edafcc11dfd7412c583f07e618a9b2ad03fe70b04095b511bf24',
    pages: 'a29d0e573a47c77753a7c3247b35f62eb624ac9c529fc29dfd8fcabc5d6fbfa2',
  }),
  hmFactoryBase('F9D_A', '1.7.0', {
    bl: 'e15ba26d5d7057ae1fd183c7730b9fa2c92a051a603117839f4c8ae784bb2418',
    ap: '5b051469a33837b989500f67d0b3a24fe26fef7086edca91cd47eecf9fc05a9a',
    sample: '09319bbe8448ed0c24c43619f5b65419ff3f594ee4c5980ec8a5c201d0f5820c',
    pages: '8acd7441722fbceff3d8f81e3f7dacbb519da6ca27a4850a8cf0edd30ad5c6d3',
  }),
  hmFactoryBase('F9D_B', '1.7.0', {
    bl: '0982a2bab1fee76ee4fdc106aff9b00cc6f95bc0bfae880559a03434db3af4a9',
    ap: '5d0bf8b5809664767c99a7eaeb0d55313dae02fe982c7e1e294e0922a96b2763',
    sample: 'ed0ed35d227a82e61ee335a0be62c34386b674258ac7c61734a218978b52b26a',
    pages: 'f25fe30c55d5ebc057df01fefd8b16c8ef582e8d05e832bd6ca18826168e5340',
  }),
  hmFactoryBase('F9D_A', '1.6.0', {
    bl: 'f01ca32d9fa452bb764828c9f505ec46edd4a75ff9cfe391fa95a2c37c11ebdb',
    ap: '17b1c0cedaee35c95cf7b5624f170bde58144d180f5822c2e3306379285f7b11',
    sample: 'da57003a2c49b2f48a2695c951d6e5e81dec3c60dfc32f54d813b98e82ae23bd',
    pages: 'd863ca23b3eb17c3b43c106ef909cd43285b93bd97b9305fe5f1fa7ced527548',
  }),
  hmFactoryBase('F9D_B', '1.6.0', {
    bl: 'e6f461ca43316a239184bc73765eda4c710efaa24e48e8447872e8548ecc46ac',
    ap: 'f5c244e42a7e0c1704b7783f204845142f7d410ce24ab68a9c6d6901f1eb5a53',
    sample: '8f8975f35a7871c2c268dacdba0223c640037d7a0800f087b70c1f8f44289fb2',
    pages: 'b01582326962684ea45a6c319024fa5befc4e2ae97709acc8ff99424e8afad38',
  }),
];
const hmLayouts = new Map(macDeviceBases.filter(base => base.chip === 'EC718HM')
  .map(base => [base.baseImages, new Map([[base.app.fsStart, base]])]));

export async function validateHmBootHeaders(bytes, profile) {
  const expected = hmBootHeadersSha256.get(profile);
  if (!expected || !(bytes instanceof Uint8Array) || bytes.length < 0x2000
      || await lierdaSha256(bytes.subarray(0, 0x2000)) !== expected) {
    throw new LocalizedError('设备启动头与已验证的 HM 固件布局不匹配。');
  }
  return true;
}

// Canonical 272-byte BL and AP headers for the verified F6D_D base. Unused
// sector padding is outside the headers and stays untouched by an APP update.
const pmBootHeaderDigests = new Map([
  [ec718pmBaseImages, {
    bl: 'e95cf80e5ed327a4ad0c6b0ea4a04f0a886d68307c88614e82dcf017781a81da',
    ap: '0d0669b1d726effdd4b0685195efaccdbf322580778354cc8dffad3f8a3e6480',
    pages: '309fc4c024852b8a5f5d60658c7313fc5405e403245bf800b384cf4ba9b8bc8d',
  }],
  [pmLiteRelocated.baseImages, {
    bl: '1aa7b5de267a03683ff7bdd31485d01989220255f0b4634b15120a3d6683736c',
    ap: 'feb6cf1c4232ead4d6a8cb3cf54adbb610e84608beb5bd5b43c05561092961ba',
    pages: '3b4eedd8d2ec06b3809bc801581e23f34107fd44c730b333d943197c74b65e33',
  }],
]);

async function matchesPmBootHeaders(bytes, expected) {
  return await lierdaSha256(bytes.subarray(0, 272)) === expected.bl
    && await lierdaSha256(bytes.subarray(0x1000, 0x1000 + 272)) === expected.ap;
}

export async function validatePmProBootHeaders(internal, profile = pmProBundle) {
  const expected = pmBootHeaderDigests.get(profile.baseImages);
  if (!expected || !await matchesPmBootHeaders(internal, expected)) {
    throw new LocalizedError('设备启动头与已验证的 PM Pro 底包不匹配。');
  }
}

// Reinstall regenerates both 4 KiB sectors. On the source device only the
// 272-byte headers are used by the bootloader; unused padding may differ.
export async function validateReinstallBootHeaders(bytes, profile, { source = false } = {}) {
  if (profile.chip === 'EC718HM') return validateHmBootHeaders(bytes, profile);
  const expected = pmBootHeaderDigests.get(profile.baseImages);
  if (expected && bytes instanceof Uint8Array && bytes.length >= 0x2000) {
    if (source) {
      if (await matchesPmBootHeaders(bytes, expected)) return true;
    } else if (await lierdaSha256(bytes.subarray(0, 0x2000)) === expected.pages) return true;
  }
  throw new LocalizedError('设备启动头与已验证的 PM 底包不匹配。');
}

// The PM Pro distribution bundle includes internal firmware and an external
// LittleFS image. Some Lite applications use the same internal partition sizes.
const pmProExternalFs = Object.freeze({
  role: 'EXT', name: 'ext_lfs', id: 0x464c5849, address: 0x80000000, capacity: 0x400000,
});
const pmProApplication = Object.freeze({
  name: 'TiRTC_pro_NT26F6D0', ...pmLargeLayout,
});
const pmProBundle = Object.freeze({
  model: 'pro-pm',
  boardLabel: 'NT26F6D0 Pro (F6D_D)',
  chip: 'EC718PM',
  size: flashSize,
  externalSize: pmProExternalFs.capacity,
  product: 'EC718PM_PRD',
  baseImages: ec718pmBaseImages,
  app: pmProApplication,
  eraseRanges: [{ start: pmProApplication.address, end: pmProApplication.fsStart }],
  preservedRanges: [{ start: 0, end: pmProApplication.address }, { start: pmProApplication.fsStart, end: flashSize }],
  storageRanges: [{ start: 0, end: flashSize },
    { start: pmProExternalFs.address, end: pmProExternalFs.address + pmProExternalFs.capacity }],
});
const hardwareProfiles = [...bootProfiles, pmLiteLarge, pmProBundle];
// Profiles of the same board, base and APP/FS boundary have stable identity.
// The two PM products can use identical addresses on either base.
const pmLayouts = new Map([
  [ec718pmBaseImages, {
    lite: new Map([[liteApplication.fsStart, ec718pm], [pmLargeLayout.fsStart, pmLiteLarge]]),
    'pro-pm': new Map([[pmLargeLayout.fsStart, pmProBundle]]),
  }],
  [pmLiteRelocated.baseImages, {
    lite: new Map([[pmLiteRelocated.app.fsStart, pmLiteRelocated]]), 'pro-pm': new Map(),
  }],
]);

export function getLierdaHardwareProfile(model, sdkVersion) {
  const hardware = hardwareProfiles.find((candidate) => candidate.model === model
    && (sdkVersion === undefined || candidate.sdkVersion === sdkVersion));
  if (!hardware) throw new LocalizedError('请选择受支持的利尔达板型。');
  return hardware;
}

// F9D_A/B/D factory NV, fuse mirror and platform information survive a clean install.
// BL and AP downloads regenerate the two boot-header sectors. A reinstall
// must verify their target hashes before resetting the device.
const hmReinstallEraseRanges = Object.freeze([
  Object.freeze({ start: 0x000000, end: 0x002000 }),
  Object.freeze({ start: 0x003000, end: 0x023000 }),
  Object.freeze({ start: 0x02d000, end: 0x7e4000 }),
]);
export const hmReinstallPreservedRanges = Object.freeze([
  Object.freeze({ start: 0x002000, end: 0x003000 }),
  Object.freeze({ start: 0x023000, end: 0x02d000 }),
  Object.freeze({ start: 0x7e4000, end: 0x800000 }),
]);

const pmReinstallEraseRanges = [{ start: 0, end: 0x2000 }, ...pmLiteRelocated.eraseRanges];
export const pmReinstallPreservedRanges = Object.freeze([
  Object.freeze({ start: 0x2000, end: 0x3000 }), ...pmLiteRelocated.preservedRanges.slice(1),
]);

export function getLierdaFlashPlan(deviceProfile, packageProfile, { legacyFullReinstall = false, mac = false } = {}) {
  const supported = profile => hardwareProfiles.includes(profile)
    || (mac && profile?.chip === 'EC718HM' && hmLayouts.get(profile.baseImages)?.get(profile.app?.fsStart) === profile)
    || ((profile?.model === 'lite' || profile?.model === 'pro-pm')
      && pmLayouts.get(profile.baseImages)?.[profile.model].get(profile.app?.fsStart) === profile);
  if (!supported(deviceProfile) || !supported(packageProfile)
      || deviceProfile.model !== packageProfile.model
      || (mac && packageProfile.chip === 'EC718HM' && packageProfile.modempkg)) {
    throw new LocalizedError('应用镜像类型与所选利尔达板型不匹配。');
  }
  const sameLayout = deviceProfile === packageProfile;
  const originalLiteLayouts = [ec718pm, pmLiteLarge];
  if ((sameLayout && deviceProfile.model !== 'lite')
      // On Mac, even the original Lite layouts can use the verified APP-only
      // path below. Keep the original full install on other platforms.
      || (!mac && originalLiteLayouts.includes(deviceProfile) && originalLiteLayouts.includes(packageProfile))) {
    const { eraseRanges, preservedRanges } = deviceProfile;
    if (deviceProfile.model === 'pro-pm') return { mode: 'pm-pro', eraseRanges, preservedRanges };
    return { mode: deviceProfile.applicationOnly ? 'app' : 'full', eraseRanges, preservedRanges };
  }
  if (deviceProfile.chip === 'EC718PM') {
    if (deviceProfile.baseImages === packageProfile.baseImages
        && !(legacyFullReinstall && deviceProfile.model === 'pro-pm')) {
      const { address, fsStart, fsSize } = packageProfile.app;
      const end = sameLayout ? fsStart : fsStart + fsSize;
      return {
        ...(sameLayout ? { mode: 'app' } : { mode: 'reinstall', appOnly: true }),
        eraseRanges: [{ start: address, end }],
        preservedRanges: [{ start: 0, end: address }, { start: end, end: deviceProfile.size }],
      };
    }
    return { mode: 'reinstall', eraseRanges: pmReinstallEraseRanges, preservedRanges: pmReinstallPreservedRanges };
  }
  if ((deviceProfile === hm170 && packageProfile === hm171)
      || (deviceProfile === hm171 && packageProfile === hm170)) {
    return { mode: 'reinstall', eraseRanges: hmReinstallEraseRanges, preservedRanges: hmReinstallPreservedRanges };
  }
  if (mac && deviceProfile.chip === 'EC718HM') {
    if (deviceProfile.baseImages === packageProfile.baseImages) {
      const { address } = packageProfile.app;
      return { mode: 'reinstall', appOnly: true,
        eraseRanges: [{ start: address, end: hmFsEnd }],
        preservedRanges: [{ start: 0, end: address }, { start: hmFsEnd, end: deviceProfile.size }] };
    }
    return { mode: 'reinstall', eraseRanges: hmReinstallEraseRanges, preservedRanges: hmReinstallPreservedRanges,
      requiresBoardConfirmation: Boolean(deviceProfile.modempkg) };
  }
  throw new LocalizedError('请选择受支持的利尔达板型。');
}

export function lierdaBootCandidates(digest, { mac = false, hmHeadersDigest } = {}) {
  if (!mac) return bootProfiles.filter(({ baseImages }) => baseImages[0].sampleSha === digest);
  return macDeviceBases.filter(base => base.baseImages[0].sampleSha === digest
    && (hmHeadersDigest === undefined || hmBootHeadersSha256.get(base) === hmHeadersDigest));
}

export function matchLierdaBootFingerprint(digest, apDigest, options) {
  const candidates = lierdaBootCandidates(digest, options).filter(({ baseImages }) =>
    apDigest === undefined || baseImages[1].sampleSha === apDigest);
  return candidates.length === 1 ? candidates[0] : undefined;
}

function readString(data, start, end) {
  return decoder.decode(data.subarray(start, end)).replace(/\0+$/u, '');
}

export function hexBytes(data, separator = '') {
  return Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join(separator);
}

export async function lierdaDigest(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

export async function lierdaSha256(data) {
  return hexBytes(await lierdaDigest(data));
}

function productName(data, view, headerEnd) {
  let product = '';
  let mode;
  for (let offset = packageHeaderLength; offset < headerEnd; offset += metadataRecordLength) {
    const field = readString(data, offset + 4, offset + 68);
    if (field === 'productname') {
      if (product || view.getUint32(offset, true) !== 2) {
        throw new LocalizedError('固件产品标识重复或格式无效。');
      }
      product = readString(data, offset + 68, offset + 132);
    }
    if (field === 'pkgmode') {
      if (mode !== undefined || view.getUint32(offset, true) !== 1) {
        throw new LocalizedError('固件打包模式重复或格式无效。');
      }
      mode = view.getUint32(offset + 68, true);
    }
  }
  return mode === 1 ? product : '';
}

export function matchesLierdaApplicationLayout(data, { fsStart, fsSize }) {
  if (data.length < 24 || hexBytes(data.subarray(0, 4)) !== '61707030') return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return view.getUint32(16, true) === fsStart && view.getUint32(20, true) === fsSize;
}

// Check the OpenKit app0 entry and both configuration pointers against this
// image. A valid FS pair alone could belong to an APP linked at another address.
function hmApplicationProfile(base, header, imageLength) {
  const layouts = hmLayouts.get(base.baseImages);
  if (!layouts || layouts.get(base.app?.fsStart) !== base
      || !(header instanceof Uint8Array) || header.length < 24) return;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const { address } = base.app;
  const fsStart = view.getUint32(16, true);
  const fsSize = view.getUint32(20, true);
  if (view.getUint32(0, true) !== 0x30707061 || fsStart <= address || fsStart % 0x1000 !== 0
      || fsSize < 0x8000 || fsStart + fsSize !== hmFsEnd) return;
  const mapped = flashBase + address;
  const end = mapped + (imageLength ?? fsStart - address);
  const entry = view.getUint32(4, true);
  const ioMap = view.getUint32(8, true);
  const cfgMap = view.getUint32(12, true);
  // OpenKit links .app_header, .iomap and .cfgmap together before .text.
  // Reject an app0 copied from a higher address even if all pointers fit in APP.
  if (end > flashBase + fsStart || !(entry & 1) || entry >= end
      || ioMap % 4 || ioMap < mapped + 24 || ioMap >= mapped + 0x1000
      || cfgMap % 4 || cfgMap <= ioMap || cfgMap + 4 > entry - 1) return;
  if (!layouts.has(fsStart)) {
    const profile = hmProfile(base.sdkVersion, base.baseImages, address, fsStart, fsSize, base.modempkg);
    hmBootHeadersSha256.set(profile, hmBootHeadersSha256.get(base));
    layouts.set(fsStart, profile);
  }
  return layouts.get(fsStart);
}

// Both supported F6D_D bases place user-reserved data and FOTA immediately
// after 0x3e4000. Only the APP/FS boundary within that area is configurable.
export function getPmApplicationLayout(base, header) {
  if (!pmLayouts.has(base?.baseImages) || !(header instanceof Uint8Array)
      || header.length < 24 || hexBytes(header.subarray(0, 4)) !== '61707030') return undefined;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const fsStart = view.getUint32(16, true);
  const fsSize = view.getUint32(20, true);
  const address = base.baseImages === ec718pmBaseImages ? liteApplication.address : pmLiteRelocated.app.address;
  if (fsStart <= address || fsSize === 0 || fsStart % 0x1000 !== 0
      || fsSize % 0x1000 !== 0 || fsStart + fsSize !== 0x3e4000) return undefined;
  return { address, capacity: fsStart - address, fsStart, fsSize };
}

function pmProfile(base, layout, model) {
  const layouts = pmLayouts.get(base.baseImages)[model];
  if (!layouts.has(layout.fsStart)) {
    const pro = model === 'pro-pm';
    const family = pro ? pmProBundle : pmLiteRelocated;
    const { address, fsStart } = layout;
    layouts.set(fsStart, Object.freeze({ ...family, baseImages: base.baseImages,
      app: Object.freeze({ ...family.app, ...layout }),
      eraseRanges: pro ? [{ start: address, end: fsStart }] : family.eraseRanges,
      preservedRanges: pro ? [{ start: 0, end: address }, { start: fsStart, end: flashSize }] : family.preservedRanges,
    }));
  }
  return layouts.get(layout.fsStart);
}

// Both PM products can use the same layout, including the original compact one.
// Require the installed application's verified product identity on every layout.
export function matchLierdaDeviceLayout(base, header, appModel, { mac = false } = {}) {
  if (mac && base.chip === 'EC718HM') return hmApplicationProfile(base, header);
  if (base.chip !== 'EC718PM') return matchesLierdaApplicationLayout(header, base.app) ? base : undefined;
  const layout = getPmApplicationLayout(base, header);
  if (!layout) return undefined;
  if (appModel === 'lite' || appModel === 'pro-pm') return pmProfile(base, layout, appModel);
}

async function checkApplication(data, hardware, name) {
  const profile = hardware.app;
  const matchesName = [profile.name, ...(profile.aliases ?? [])].some(prefix => name === prefix
    || (name.startsWith(prefix + '_') && /^[\w.-]+$/u.test(name)));
  if (!matchesName) {
    throw new LocalizedError('应用镜像类型与所选利尔达板型不匹配。');
  }
  if (!matchesLierdaApplicationLayout(data, profile)) {
    throw new LocalizedError('应用镜像标识或文件系统布局与所选型号分区不匹配。');
  }
  if (hardware.chip === 'EC718PM') {
    const reported = await readPmApplicationModel(data, profile, (offset, length) => {
      const relative = offset - profile.address;
      return data.subarray(relative, relative + length);
    }, data.length);
    if (reported !== hardware.model) {
      throw new LocalizedError('应用镜像标识或文件系统布局与所选型号分区不匹配。');
    }
  }
}

export async function parseLierdaPackage(input, { model, stage, filename, sha256: expectedSha, mac = false } = {}) {
  if (stage !== 'app') throw new LocalizedError('所选利尔达板型需要应用固件包。');
  const pmPro = model === 'pro-pm';
  const boardProfile = getLierdaHardwareProfile(model);
  const board = lierdaBoards.find(board => board.model === model);
  if (!(input instanceof ArrayBuffer || input instanceof Uint8Array)
      || input.byteLength < packageHeaderLength || input.byteLength > lierdaPackageSizeLimit(board)) {
    throw new LocalizedError(pmPro ? '请提供 NT26F6D0 Pro 的完整 BINPKG。' : '请提供匹配的利尔达内部 Flash binpkg。');
  }

  // Use the same snapshot for the container hash, image checks, and transfer.
  const bytes = new Uint8Array(input).slice();
  const view = new DataView(bytes.buffer);
  if (!packageMagic.every((byte, index) => bytes[index] === byte)
      || readString(bytes, 20, 26) !== 'SHA256') {
    throw new LocalizedError('BINPKG 文件头无效或哈希格式不受支持。');
  }
  const imageCount = view.getUint32(16, true);
  const expectedImageCount = pmPro ? 5 : 4;
  if (imageCount > expectedImageCount) {
    throw new LocalizedError(pmPro
      ? '固件包含此板型暂不支持的额外镜像或配置。'
      : '此板型仅支持四个内部 Flash 镜像。固件含额外镜像或配置。');
  }
  if (imageCount < expectedImageCount) {
    if (pmPro) throw new LocalizedError('NT26F6D0 Pro 需要包含 BL、AP、CP、APP 和 ext_lfs 的完整固件包。');
    throw new LocalizedError('固件须包含 BL、AP、CP 和 APP 四个内部 Flash 镜像。');
  }
  const count = view.getUint16(28, true);
  const headerLength = view.getUint16(30, true);
  let offset = packageHeaderLength + headerLength;
  if (count * metadataRecordLength !== headerLength || offset + imageHeaderLength > bytes.length
      || productName(bytes, view, offset) !== boardProfile.product) {
    throw new LocalizedError(localizedMessage('固件产品或扩展头与 @0 不匹配。', boardProfile.product));
  }

  const sha256 = await lierdaSha256(bytes);
  if (expectedSha !== undefined
      && (typeof expectedSha !== 'string' || sha256 !== expectedSha.toLowerCase())) {
    throw new LocalizedError('固件包 SHA-256 与公布的摘要不一致。');
  }
  // The descriptor selects a candidate base. The actual BL, AP and CP bytes
  // must each match that base before the package can be used.
  const blSha = readString(bytes, offset + 80, offset + 144).toLowerCase();
  let profile = bootProfiles.find(candidate => candidate.chip === boardProfile.chip && candidate.baseImages[0].digest === blSha)
    ?? boardProfile;
  const specs = [...profile.baseImages, { role: 'APP', id: 0x464c5849 }];
  if (pmPro) specs.push(pmProExternalFs);
  const images = [];
  for (const image of specs) {
    const start = offset + imageHeaderLength;
    if (start > bytes.length) throw new LocalizedError(localizedMessage('@0 镜像头越界。', image.role));
    const name = readString(bytes, offset, offset + 64);
    const capacity = view.getUint32(offset + 68, true);
    const length = view.getUint32(offset + 76, true);
    const end = start + length;
    const data = bytes.subarray(start, end);
    if (mac && image.role === 'APP' && boardProfile.chip === 'EC718HM') {
      const layout = hmApplicationProfile(profile, data, data.length);
      if (!layout || layout.app.capacity !== capacity) {
        throw new LocalizedError('应用镜像标识或文件系统布局与所选型号分区不匹配。');
      }
      profile = layout;
    }
    if (image.role === 'APP' && boardProfile.chip === 'EC718PM') {
      const layout = getPmApplicationLayout(profile, data);
      if (!layout || layout.capacity !== capacity) {
        throw new LocalizedError('应用镜像标识或文件系统布局与所选型号分区不匹配。');
      }
      profile = pmProfile(profile, layout, model);
    }
    const spec = image.role === 'APP' ? { ...image, ...profile.app } : image;
    const external = spec === pmProExternalFs;
    const address = view.getUint32(offset + 64, true) - (external ? 0 : flashBase);
    const recordedOffset = view.getUint32(offset + 72, true);
    const allowedRanges = profile.storageRanges ??
      (profile.applicationOnly && spec.role !== 'APP' ? profile.preservedRanges : profile.eraseRanges);
    const insideRange = allowedRanges.some(({ start, end }) =>
      start <= address && address + capacity <= end);
    if (address !== spec.address || capacity !== spec.capacity || recordedOffset !== offset
        || !length || length > capacity || end > bytes.length || !insideRange
        || ((spec.digest || external) && (name !== spec.name || length !== capacity))) {
      throw new LocalizedError(localizedMessage('@0 镜像地址、容量或位置与利尔达分区不匹配。', spec.role));
    }
    if (spec.role === 'APP') await checkApplication(data, profile, name);
    if (external && readString(bytes, offset + 336, start) !== 'EFID01') {
      throw new LocalizedError('NT26F6D0 Pro 的 ext_lfs 镜像必须指定 SPI1 外置 Flash（EFID01）。');
    }
    if (external && String.fromCharCode(...data.subarray(8, 16)) !== 'littlefs') {
      throw new LocalizedError('NT26F6D0 Pro 的 ext_lfs 缺少外置 LittleFS 文件系统标识。');
    }
    const digest = await lierdaDigest(data);
    const hash = hexBytes(digest);
    if (readString(bytes, offset + 80, offset + 144).toLowerCase() !== hash) {
      throw new LocalizedError(localizedMessage('@0 镜像 SHA-256 与固件包记录不一致。', spec.role));
    }
    if (spec.digest && hash !== spec.digest) {
      throw new LocalizedError(localizedMessage('@0 镜像与已验证底包不一致。', spec.role));
    }
    images.push({ role: spec.role, imageId: spec.id, address, capacity, data, digest, sha: hash });
    offset = end;
  }
  if (offset !== bytes.length) throw new LocalizedError('固件有额外镜像或未识别数据。');

  return { bytes, filename, model, stage, sha256, byteLength: bytes.length, images, profile };
}
