import { LocalizedError, t } from './i18n.mjs';
import { lierdaSha256 } from './lierda-package.mjs';
import { LPC_SYNC, sendCommand, synchronize } from './lierda-serial.mjs';

const digestPattern = /^[0-9a-f]{64}$/u;
const backupNamePattern = /^lierda-pro-pm-internal-spi1-\d{17}-[0-9a-f]{8}\.bin$/u;
const recordError = () => new LocalizedError('PM Pro 本地续刷记录无效，请保留原始备份。');

export async function readLierdaFlashIdentity(io) {
  await synchronize(io, LPC_SYNC, 'LPC');
  // Factory flash_uuid_rd selects the internal NOR (storage IE 01 E0).
  const uid = await sendCommand(io, 0x25, Uint8Array.of(1, 0xe0), { lpc: true });
  // Short or erased responses cannot bind an interrupted write to an individual NOR.
  // The factory response is variable-length; serial numbers need not appear random.
  if (uid.length < 8 || uid.every(byte => byte === 0) || uid.every(byte => byte === 0xff)) return null;
  return lierdaSha256(uid);
}

function validRecord(record, identity) {
  return record?.version === 1 && record.identity === identity && digestPattern.test(identity)
    && ['external', 'internal', 'verified'].includes(record.stage)
    && (record.reinstall === undefined || record.reinstall === true)
    && (record.appOnly === undefined || (record.reinstall && record.appOnly === true))
    && (record.fsDigest === undefined || (!record.reinstall && record.stage !== 'external'
      && typeof record.fsDigest === 'string' && digestPattern.test(record.fsDigest)))
    && digestPattern.test(record.packageSha) && digestPattern.test(record.digest)
    && backupNamePattern.test(record.name);
}

function sameRecord(a, b) {
  if (!a || !b) return a === b;
  return a.identity === b.identity && a.packageSha === b.packageSha && a.digest === b.digest
    && a.name === b.name && a.stage === b.stage && a.fsDigest === b.fsDigest
    && a.reinstall === b.reinstall && a.appOnly === b.appOnly;
}

async function directory() {
  if (!navigator.storage?.getDirectory) throw new LocalizedError('当前浏览器无法保存 PM Pro 续刷记录。');
  return (await navigator.storage.getDirectory()).getDirectoryHandle('lierda-flash-backup', { create: true });
}

async function readRecord(folder, identity) {
  if (!digestPattern.test(identity)) throw recordError();
  let file;
  try {
    const handle = await folder.getFileHandle('pm-pro-' + identity + '.json');
    file = await handle.getFile();
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
  // OPFS creates an empty entry before the first atomic writable is committed.
  // No flash write is issued until this first record has been read back.
  if (file.size === 0) return null;
  if (file.size > 2048) throw recordError();
  let record;
  try {
    record = JSON.parse(await file.text());
  } catch {
    throw recordError();
  }
  if (!validRecord(record, identity)) throw recordError();
  return record;
}

export const pmProRecoveryStore = {
  async find(identity) {
    return readRecord(await directory(), identity);
  },
  async hasPending() {
    const folder = await directory();
    for await (const [name] of folder.entries()) {
      const id = /^pm-pro-([0-9a-f]{64})\.json$/u.exec(name)?.[1];
      if (!id) continue;
      try {
        const record = await readRecord(folder, id);
        if (record && record.stage !== 'verified') return true;
      } catch {
        // An unreadable journal cannot be ruled out for a NOR without a UID.
        return true;
      }
    }
    return false;
  },
  async load(record) {
    if (!validRecord(record, record?.identity)) throw recordError();
    const folder = await directory();
    const handle = await folder.getFileHandle(record.name);
    const file = await handle.getFile();
    if (file.size !== 0x800000) throw recordError();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (await lierdaSha256(bytes) !== record.digest) throw recordError();
    return { bytes, digest: record.digest, packageSha: record.packageSha, name: record.name, handle,
      location: t('浏览器本地文件 @0', record.name) };
  },
  async replace(identity, previous, next) {
    const folder = await directory();
    if (!sameRecord(await readRecord(folder, identity), previous)) throw recordError();
    const filename = 'pm-pro-' + identity + '.json';
    if (!next) {
      await folder.removeEntry(filename);
      return;
    }
    if (!validRecord(next, identity)) throw recordError();
    const handle = await folder.getFileHandle(filename, { create: true });
    let writer;
    try {
      writer = await handle.createWritable();
      await writer.write(JSON.stringify(next));
      await writer.close();
    } catch (error) {
      if (writer) await writer.abort().catch(() => {});
      // An interrupted first create may have left an empty directory entry.
      if (!previous && (await handle.getFile()).size === 0) await folder.removeEntry(filename).catch(() => {});
      throw error;
    }
    if (!sameRecord(await readRecord(folder, identity), next)) throw recordError();
  },
};

// Mac internal-only writes have no SPI1 phase. Store no offsets or commands:
// derive the source from the backup and the target from the selected BINPKG.
const invalidInternal = () => new LocalizedError('本地续刷记录或原始备份无效，请保留备份并重新核对设备。');
const internalName = identity => 'mac-internal-' + identity + '.json';

function validateInternal(record, identity) {
  const match = /^lierda-(lite|pro-f9)-\d{17}-[0-9a-f]{8}\.bin$/u.exec(record?.name);
  if (!match || typeof record.name !== 'string' || record.model !== match[1] || record.version !== 1 || record.identity !== identity
      || !['app', 'layout', 'base'].includes(record.scope)
      || ![identity, record.digest, record.packageSha].every(value => typeof value === 'string' && digestPattern.test(value))) {
    throw invalidInternal();
  }
}

async function findInternal(folder, identity) {
  if (typeof identity !== 'string' || !digestPattern.test(identity)) throw invalidInternal();
  let file;
  try {
    file = await (await folder.getFileHandle(internalName(identity))).getFile();
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
  if (file.size === 0) return null;
  if (file.size > 2048) throw invalidInternal();
  let record;
  try {
    record = JSON.parse(await file.text());
  } catch {
    throw invalidInternal();
  }
  validateInternal(record, identity);
  return record;
}

async function checkInternal(folder, record) {
  const current = await findInternal(folder, record.identity);
  if (!sameRecord(current, record) || current.model !== record.model || current.scope !== record.scope) throw invalidInternal();
}

export const macInternalRecoveryStore = {
  async hasPending() {
    for await (const [name] of (await directory()).entries()) {
      if (/^mac-internal-[0-9a-f]{64}\.json$/u.test(name)) return true;
    }
    return false;
  },
  async find(identity) {
    return findInternal(await directory(), identity);
  },
  async load(record) {
    const folder = await directory();
    await checkInternal(folder, record);
    const handle = await folder.getFileHandle(record.name);
    const file = await handle.getFile();
    if (file.size !== (record.model === 'lite' ? 0x400000 : 0x800000)) throw invalidInternal();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (await lierdaSha256(bytes) !== record.digest) throw invalidInternal();
    return { bytes, digest: record.digest, packageSha: record.packageSha, name: record.name, handle,
      location: t('浏览器本地文件 @0', record.name) };
  },
  async save(record) {
    validateInternal(record, record.identity);
    const folder = await directory();
    const handle = await folder.getFileHandle(internalName(record.identity), { create: true });
    const writer = await handle.createWritable({ mode: 'exclusive' });
    try {
      if (await findInternal(folder, record.identity)) throw invalidInternal();
      await writer.write(JSON.stringify(record));
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
    await checkInternal(folder, record);
  },
  async clear(record) {
    const folder = await directory();
    await checkInternal(folder, record);
    await folder.removeEntry(internalName(record.identity));
  },
};
