import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { connectLierda } from '../src/lierda.mjs';
import { getLierdaHardwareProfile } from '../src/lierda-package.mjs';
import { persistLierdaFlashBackup } from '../src/lierda-workflow.mjs';
import { macInternalRecoveryStore, pmProRecoveryStore, readLierdaFlashIdentity } from '../src/lierda-recovery.mjs';
import { makePmFixture, pmProFixtureProfile, simulateHmFlash } from './fixtures/lierda-hm.mjs';
import { downloadPort, lpcWire, useSyntheticAgent } from './fixtures/lierda-port.mjs';

function originStorage(t) {
  const files = new Map();
  const folder = {
    async *entries() {
      for (const name of files.keys()) yield [name, await this.getFileHandle(name)];
    },
    async getFileHandle(name, options) {
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
        files.set(name, new Blob([]));
      }
      return {
        async getFile() { return files.get(name); },
        async createWritable() {
          let contents;
          return {
            async write(bytes) { contents = new Blob([bytes]); },
            async close() { files.set(name, contents); },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) { files.delete(name); },
  };
  const storage = { async getDirectory() { return { async getDirectoryHandle() { return folder; } }; } };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  });
  return files;
}

function setup(t, uid = Buffer.from('21c5951cdb97a084', 'hex')) {
  const files = originStorage(t);
  const pins = new Map();
  const profile = getLierdaHardwareProfile('pro-pm');
  const board = makePmFixture(profile, pins);
  useSyntheticAgent(t, pins);
  const flash = simulateHmFlash(board.memory, { external: board.external, uid });
  const reconnect = () => connectLierda(downloadPort(null, { flash }), { recovery: pmProRecoveryStore });
  const saveBackup = async (bytes, digest) => {
    const backup = await persistLierdaFlashBackup(bytes, digest, 'pro-pm');
    flash.markBackupSaved();
    return backup;
  };
  return { ...board, files, uid, flash, reconnect, saveBackup, pins };
}

for (const [stage, imageId] of [['before BL', 0x4f424d49], ['before APP', 0x464c5849]]) {
  test('PM Pro recovers an interrupted partition migration ' + stage, async t => {
    const { files, pins, uid, flash, memory, external, reconnect, saveBackup } = setup(t);
    const target = pmProFixtureProfile('December', true);
    const next = makePmFixture(target, pins);
    const identity = createHash('sha256').update(uid).digest('hex');
    const original = Buffer.concat([memory, external]);
    const first = await reconnect();
    const reply = flash.reply;
    flash.reply = frame => {
      if (frame[2] === 0x4c && frame[0] === 0x42 && frame.readUInt32LE(8) === imageId) {
        flash.reply = reply;
        throw new Error('Power loss before programming ' + stage);
      }
      return reply(frame);
    };
    await assert.rejects(first.writeLierda(next.firmware, { saveBackup, allowReinstall: true }), /Power loss/);
    await first.close();
    assert.ok(external.equals(next.resource), 'SPI1 was written before the internal migration');
    assert.ok(memory.subarray(target.app.address, target.app.address + 24).every(byte => byte === 0xff));
    const journal = await pmProRecoveryStore.find(identity);
    assert.equal(journal.stage, 'internal');
    assert.equal(journal.reinstall, true);
    const saved = files.get(journal.name);
    assert.ok(original.equals(new Uint8Array(await saved.arrayBuffer())));
    async function checkBlocked() {
      const fresh = await reconnect();
      try {
        assert.equal(fresh.lierdaModel, null);
        await assert.rejects(fresh.writeLierda(next.firmware, { allowReinstall: true, saveBackup: assert.fail }));
      } finally { await fresh.close(); }
    }
    uid[0] ^= 1;
    await checkBlocked();
    uid[0] ^= 1;
    memory[0x3ff088] ^= 1;
    await checkBlocked();
    memory[0x3ff088] ^= 1;
    const resumed = await reconnect();
    t.after(() => resumed.close());
    assert.equal(resumed.lierdaModel, 'pro-pm', resumed.lierdaCompatibilityIssue);
    assert.equal(resumed.lierdaRecoveryPackageSha, journal.packageSha);
    const other = Buffer.from(next.firmware.bytes);
    other[50] ^= 1;
    await assert.rejects(resumed.writeLierda({ ...next.firmware, bytes: other, sha256: undefined },
      { allowReinstall: true, saveBackup: assert.fail }), /上次中断的固件/);
    const result = await resumed.writeLierda(next.firmware, { allowReinstall: true, saveBackup: assert.fail });
    assert.deepEqual(result.verifiedImages.map(x => x.role), ['EXT', 'BL', 'AP', 'CP', 'APP']);
    assert.equal(result.backupHash, journal.digest);
    assert.equal(await pmProRecoveryStore.find(identity), null);
    assert.equal(files.get(journal.name), saved);
    assert.ok(next.memory.subarray(0, 0x2000).equals(memory.subarray(0, 0x2000)));
    assert.ok(next.app.equals(memory.subarray(target.app.address, target.app.address + next.app.length)));
    assert.ok(external.equals(next.resource));
    assert.ok(original.subarray(0x3f1000, 0x400000).equals(memory.subarray(0x3f1000, 0x400000)));
    await resumed.reset();
  });
}

for (const interruption of ['during boot erase', 'after boot rewrite', 'during app-only erase', 'with marked APP-only scope and damaged boot']) {
  test('PM Pro resolves a recorded same-base migration ' + interruption, async t => {
    const { files, pins, uid, flash, memory, external, reconnect, saveBackup } = setup(t);
    const target = pmProFixtureProfile('OpenKit', true);
    const next = makePmFixture(target, pins);
    const identity = createHash('sha256').update(uid).digest('hex');
    const original = Buffer.concat([memory, external]);
    const digest = createHash('sha256').update(original).digest('hex');
    const backup = await saveBackup(original, digest);
    const saved = files.get(backup.name);
    const packageSha = createHash('sha256').update(next.firmware.bytes).digest('hex');
    const markedAppOnly = interruption === 'with marked APP-only scope and damaged boot';
    await pmProRecoveryStore.replace(identity, null, {
      version: 1, identity, stage: 'internal', name: backup.name, digest, packageSha, reinstall: true,
      ...(markedAppOnly ? { appOnly: true } : {}),
    });
    next.resource.copy(external);
    if (interruption === 'during boot erase' || markedAppOnly) {
      // Both boot pages and the first BL sector are already erased.
      memory.fill(0xff, 0, 0x2000);
      memory.fill(0xff, 0x3000, 0x4000);
    } else if (interruption === 'after boot rewrite') {
      // The base is intact again, while the old erase left the hibernation,
      // APP, filesystem and raw user areas blank before APP was rewritten.
      memory.fill(0xff, 0x28e000, 0x3f1000);
    } else {
      memory.fill(0xff, target.app.address, target.app.address + 0x1000);
    }
    const afterInterruption = Buffer.from(memory);
    const resumed = await reconnect();
    t.after(() => resumed.close());
    assert.equal(resumed.lierdaModel, 'pro-pm', resumed.lierdaCompatibilityIssue);
    assert.equal(resumed.lierdaRecoveryPackageSha, packageSha);
    const options = { saveBackup: assert.fail, allowReinstall: true };
    const other = Buffer.from(next.firmware.bytes);
    other[50] ^= 1;
    await assert.rejects(resumed.writeLierda({ ...next.firmware, bytes: other, sha256: undefined }, options),
      /上次中断的固件/);
    assert.deepEqual(flash.erased, []);
    assert.deepEqual(flash.externalWritten, []);
    if (markedAppOnly) {
      assert.equal(resumed.lierdaLegacyFullReinstall, false);
      await assert.rejects(resumed.writeLierda(next.firmware, options), /底包|启动头|保留区/);
      assert.deepEqual(flash.erased, []);
      assert.deepEqual(flash.written, []);
      assert.deepEqual(flash.externalWritten, []);
      assert.equal((await pmProRecoveryStore.find(identity)).appOnly, true);
      return;
    }
    const result = await resumed.writeLierda(next.firmware, options);
    const appOnly = interruption !== 'during boot erase';
    assert.deepEqual(result.verifiedImages.map(image => image.role),
      appOnly ? ['EXT', 'APP'] : ['EXT', 'BL', 'AP', 'CP', 'APP']);
    assert.equal(result.backupHash, digest);
    assert.equal(await pmProRecoveryStore.find(identity), null);
    assert.equal(files.get(backup.name), saved);
    assert.ok(next.app.equals(memory.subarray(target.app.address, target.app.address + next.app.length)));
    assert.ok(external.equals(next.resource));
    for (const [start, end] of [[0x2000, 0x3000], [0x19000, 0x1e000], [0x3f1000, 0x400000]]) {
      assert.ok(memory.subarray(start, end).equals(original.subarray(start, end)));
    }
    if (appOnly) {
      assert.ok(flash.erased.every(offset => offset >= target.app.address && offset < 0x3e4000));
      assert.ok(memory.subarray(0, target.app.address).equals(afterInterruption.subarray(0, target.app.address)));
      assert.ok(memory.subarray(0x3e4000).equals(afterInterruption.subarray(0x3e4000)));
    }
    await resumed.reset();
  });
}

test('a completed PM Pro migration with an uncleared journal preserves new user files and hibernation data', async t => {
  const { files, pins, uid, flash, memory, external, reconnect, saveBackup } = setup(t);
  const target = pmProFixtureProfile('December', true);
  const next = makePmFixture(target, pins);
  const identity = createHash('sha256').update(uid).digest('hex');
  const original = Buffer.concat([memory, external]);
  const replace = pmProRecoveryStore.replace.bind(pmProRecoveryStore);
  let cleanupFails = true;
  t.mock.method(pmProRecoveryStore, 'replace', async (id, before, after) => {
    if (cleanupFails && (!after || after.stage === 'verified')) throw new Error('Storage unavailable');
    await replace(id, before, after);
  });
  const first = await reconnect();
  const completed = await first.writeLierda(next.firmware, { saveBackup, allowReinstall: true });
  await first.reset();
  await first.close();
  const journal = await pmProRecoveryStore.find(identity);
  assert.equal(journal.stage, 'internal');
  assert.equal(journal.reinstall, true);
  const originalFile = files.get(journal.name);
  assert.ok(original.equals(new Uint8Array(await originalFile.arrayBuffer())));

  const newFile = Buffer.from('user settings after reboot');
  const userOffset = target.app.fsStart + 0x2100;
  newFile.copy(memory, userOffset);
  // The firmware also writes outside AppFS when it hibernates.
  const hibernationOffset = 0x27a000;
  memory[hibernationOffset] = 0x46;
  const writeCounts = () => [flash.erased.length, flash.written.length, flash.externalWritten.length];
  const counts = writeCounts();
  const reply = flash.reply;
  flash.reply = frame => {
    if (frame[2] === 0x4c && (frame[0] === 0x10 || frame[0] === 0x42 ||
        (frame[0] === 0xe0 && frame.readUInt32LE(8) === 0x142))) throw new Error('Write attempted during retry');
    return reply(frame);
  };
  const options = { saveBackup: assert.fail, allowReinstall: true };
  for (const [bytes, offset] of [[external, external.length - 1], [memory, target.app.address + 0x4000]]) {
    bytes[offset] ^= 1;
    const damaged = await reconnect();
    try {
      await assert.rejects(damaged.writeLierda(next.firmware, options), 'damaged target must not pass verification');
      await assert.rejects(damaged.reset(), /请先完成/);
    } finally { await damaged.close(); }
    bytes[offset] ^= 1;
    assert.deepEqual(await pmProRecoveryStore.find(identity), journal);
  }
  cleanupFails = false;
  const intact = await reconnect();
  t.after(() => intact.close());
  const checked = await intact.writeLierda(next.firmware, options);
  assert.deepEqual(checked, completed);
  assert.deepEqual(writeCounts(), counts);
  assert.ok(newFile.equals(memory.subarray(userOffset, userOffset + newFile.length)));
  assert.equal(memory[hibernationOffset], 0x46);
  assert.equal(await pmProRecoveryStore.find(identity), null);
  assert.equal(files.get(journal.name), originalFile);
  assert.equal(files.size, 1);
});

test('PM Pro recovery survives a closed page, binds the exact device, original backup and package', async t => {
  const { files, uid, flash, reconnect, saveBackup, firmware, memory, external, resource } = setup(t);
  const identity = createHash('sha256').update(uid).digest('hex');
  const before = Buffer.concat([memory, external]);
  const session = await reconnect();
  const reply = flash.reply;
  flash.reply = frame => {
    const result = reply(frame);
    if (frame[2] === 0x4c && frame[0] === 0x10) {
      flash.reply = reply;
      throw new Error('Power loss after erasing the first APP sector');
    }
    return result;
  };
  await assert.rejects(session.writeLierda(firmware, { saveBackup }), /Power loss/);
  await session.close();
  const journal = await pmProRecoveryStore.find(identity);
  assert.equal(journal.stage, 'internal');
  const originalFile = files.get(journal.name);
  assert.ok(before.equals(new Uint8Array(await originalFile.arrayBuffer())));
  assert.deepEqual(memory.subarray(0x2a6000, 0x2a6004), Buffer.alloc(4, 0xff));

  async function remainsBlocked() {
    const fresh = await reconnect();
    try {
      assert.equal(fresh.lierdaModel, null);
      await assert.rejects(fresh.writeLierda(firmware, { saveBackup: assert.fail }));
    } finally { await fresh.close(); }
  }
  const previousId = Buffer.from(uid);
  uid[0] ^= 1;
  await remainsBlocked();
  uid.fill(0xff);
  await remainsBlocked();
  previousId.copy(uid);
  memory[0x19100] ^= 1; // protected factory bytes
  await remainsBlocked();
  memory[0x19100] ^= 1;
  files.set(journal.name, new Blob([new Uint8Array(0x800000)]));
  await remainsBlocked();
  files.set(journal.name, originalFile);

  const fresh = await reconnect();
  t.after(() => fresh.close());
  assert.equal(fresh.lierdaModel, 'pro-pm');
  assert.equal(fresh.lierdaRecoveryBackup.name, journal.name);
  const other = Buffer.from(firmware.bytes);
  other[50] ^= 1; // same valid images, different container digest
  await assert.rejects(fresh.writeLierda({ ...firmware, bytes: other, sha256: undefined },
    { saveBackup: assert.fail }), /上次中断的固件/);
  const result = await fresh.writeLierda(firmware, { saveBackup: assert.fail });
  assert.deepEqual(result.verifiedImages.map(x => x.role), ['EXT', 'APP']);
  assert.equal(result.backupHash, journal.digest);
  assert.equal(await pmProRecoveryStore.find(identity), null);
  assert.equal(files.size, 1);
  assert.equal(files.get(journal.name), originalFile);
  assert.ok(external.equals(resource));
});

test('an interrupted external write keeps the original backup and cannot identify an erased APP', async t => {
  const { files, flash, uid, memory, reconnect, saveBackup, firmware } = setup(t);
  const session = await reconnect();
  const reply = flash.reply;
  flash.reply = frame => {
    if (frame[2] === 0x4c && frame[0] === 0xe0 && frame.readUInt32LE(8) === 0x142) {
      flash.reply = reply;
      throw new Error('Power loss at SPI1 programming');
    }
    return reply(frame);
  };
  await assert.rejects(session.writeLierda(firmware, { saveBackup }), /Power loss/);
  await session.close();
  const journal = await pmProRecoveryStore.find(createHash('sha256').update(uid).digest('hex'));
  assert.equal(journal.stage, 'external');
  const saved = files.get(journal.name);
  const appHeader = Buffer.from(memory.subarray(0x2a6000, 0x2a6018));
  memory.fill(0xff, 0x2a6000, 0x2a6018);
  const damaged = await reconnect();
  assert.equal(damaged.lierdaModel, null, 'external stage did not authorize internal erasure');
  await damaged.close();
  appHeader.copy(memory, 0x2a6000);
  const intact = await reconnect();
  t.after(() => intact.close());
  assert.equal(intact.lierdaModel, 'pro-pm');
  assert.equal(intact.lierdaRecoveryPackageSha, journal.packageSha);
  const result = await intact.writeLierda(firmware, { saveBackup: assert.fail });
  assert.equal(result.backupHash, journal.digest);
  assert.equal(intact.lierdaRecoveryPackageSha, undefined);
  assert.equal(files.size, 1);
  assert.equal(files.get(journal.name), saved);
});

test('an intact PM Pro can retain new user files across a second interruption during APP erasure', async t => {
  const { flash, files, uid, memory, external, firmware, reconnect, saveBackup } = setup(t);
  const identity = createHash('sha256').update(uid).digest('hex');
  const { fsStart, fsSize } = getLierdaHardwareProfile('pro-pm').app;
  const initial = Buffer.concat([memory, external]);
  const reply = flash.reply;
  function interruptAfter(command) {
    flash.reply = frame => {
      const result = reply(frame);
      if (frame[2] === 0x4c && frame[0] === command) {
        flash.reply = reply;
        throw new Error('Power loss');
      }
      return result;
    };
  }

  const first = await reconnect();
  interruptAfter(0x44); // SPI1 programmed, internal application is still runnable.
  await assert.rejects(first.writeLierda(firmware, { saveBackup }), /Power loss/);
  await first.close();
  const pending = await pmProRecoveryStore.find(identity);
  assert.equal(pending.stage, 'external');
  await assert.rejects(pmProRecoveryStore.replace(identity, pending,
    { ...pending, fsDigest: 'a'.repeat(64) }), /续刷记录无效/);
  await assert.rejects(pmProRecoveryStore.replace(identity, pending,
    { ...pending, stage: 'internal', fsDigest: 'incomplete' }), /续刷记录无效/);
  const originalFile = files.get(pending.name);
  memory[fsStart + 9] ^= 0x55;
  const updatedFs = Buffer.from(memory.subarray(fsStart, fsStart + fsSize));

  const second = await reconnect();
  assert.equal(second.lierdaModel, 'pro-pm');
  memory[0x3f4000] ^= 1; // Outside the user FS, even while the original APP is intact.
  const externalWrites = flash.externalWritten.length;
  await assert.rejects(second.writeLierda(firmware, { saveBackup: assert.fail }), /保留区/);
  assert.equal(flash.externalWritten.length, externalWrites);
  memory[0x3f4000] ^= 1;
  interruptAfter(0x10); // The next connection must recover without a working APP.
  await assert.rejects(second.writeLierda(firmware, { saveBackup: assert.fail }), /Power loss/);
  await second.close();
  const advanced = await pmProRecoveryStore.find(identity);
  assert.equal(advanced.stage, 'internal');
  assert.equal(advanced.fsDigest, createHash('sha256').update(updatedFs).digest('hex'));

  memory[fsStart + 9] ^= 1;
  const changed = await reconnect();
  assert.equal(changed.lierdaModel, null, 'an erased APP cannot recapture a different FS');
  await changed.close();
  memory[fsStart + 9] ^= 1;
  const last = await reconnect();
  t.after(() => last.close());
  assert.equal(last.lierdaModel, 'pro-pm');
  const result = await last.writeLierda(firmware, { saveBackup: assert.fail });
  assert.equal(result.backupHash, pending.digest);
  assert.equal(await pmProRecoveryStore.find(identity), null);
  assert.ok(updatedFs.equals(memory.subarray(fsStart, fsStart + fsSize)));
  assert.equal(files.get(pending.name), originalFile);
  assert.ok(initial.equals(new Uint8Array(await originalFile.arrayBuffer())));
});

for (const stopAt of ['擦除固件区域', '回读校验']) {
  test(`PM Pro resumes after the runnable APP updates user files at ${stopAt}`, async t => {
    const { files, flash, uid, memory, firmware, reconnect, saveBackup, app } = setup(t);
    const { address, capacity, fsStart } = getLierdaHardwareProfile('pro-pm').app;
    const identity = createHash('sha256').update(uid).digest('hex');
    const first = await reconnect();
    await assert.rejects(first.writeLierda(firmware, {
      saveBackup, onProgress(_, step) { if (step === stopAt) throw new Error('Power loss'); },
    }), /Power loss/);
    await first.close();
    const original = await pmProRecoveryStore.find(identity);
    const file = files.get(original.name);
    assert.equal(original.stage, 'internal');
    memory[fsStart + 11] ^= 1; // The original or newly installed APP ran before reconnecting.
    const userByte = memory[fsStart + 11];

    let resumed = await reconnect();
    t.after(() => resumed.close());
    assert.equal(resumed.lierdaModel, 'pro-pm');
    const writes = flash.externalWritten.length;
    const appTail = address + capacity - 1;
    memory[appTail] ^= 1; // The startup code still identifies as Pro, but the full APP differs.
    await assert.rejects(resumed.writeLierda(firmware, { saveBackup: assert.fail }), /保留区/);
    memory[appTail] ^= 1;
    memory[0x19100] ^= 1; // A changed user filesystem must never mask changed factory data.
    await assert.rejects(resumed.writeLierda(firmware, { saveBackup: assert.fail }), /保留区/);
    memory[0x19100] ^= 1;
    assert.deepEqual(await pmProRecoveryStore.find(identity), original);
    assert.equal(flash.externalWritten.length, writes);

    if (stopAt === '擦除固件区域') {
      const reply = flash.reply;
      flash.reply = frame => {
        const result = reply(frame);
        if (frame[0] === 0x10 && frame[2] === 0x4c) {
          flash.reply = reply;
          throw new Error('Power loss during resumed erase');
        }
        return result;
      };
      await assert.rejects(resumed.writeLierda(firmware, { saveBackup: assert.fail }), /resumed erase/);
      await resumed.close();
      resumed = await reconnect(); // APP is now incomplete; the newer FS checkpoint must already be durable.
      assert.equal(resumed.lierdaModel, 'pro-pm');
    }
    const result = await resumed.writeLierda(firmware, { saveBackup: assert.fail });
    assert.equal(result.backupHash, original.digest);
    assert.equal(memory[fsStart + 11], userByte);
    assert.ok(app.equals(memory.subarray(address, address + app.length)));
    assert.equal(await pmProRecoveryStore.find(identity), null);
    assert.equal(files.get(original.name), file);
  });
}

test('Flash identity accepts structured serials at factory response lengths and checks every reply', async () => {
  for (const uid of [Buffer.from('0101010101010102', 'hex'), Buffer.from('0001020304050607', 'hex'),
    Buffer.from('11221122112211221122112211221122', 'hex'), Buffer.alloc(32, 0x77)]) {
    assert.equal(await readLierdaFlashIdentity(lpcWire(frame => {
      assert.equal(frame.toString('hex'), '25004cb30200004f01e04f5088d1');
      return { data: uid };
    })), createHash('sha256').update(uid).digest('hex'));
  }
  for (const data of [Buffer.alloc(0), Buffer.of(0x20, 0x36), Buffer.alloc(8), Buffer.alloc(16, 0xff)]) {
    assert.equal(await readLierdaFlashIdentity(lpcWire(() => ({ data }))), null);
  }
  const data = Buffer.alloc(8, 0xff);
  await assert.rejects(readLierdaFlashIdentity(lpcWire(() => ({ data, damage: true }))), /CRC32/);
  await assert.rejects(readLierdaFlashIdentity(lpcWire(() => ({ data, status: 0x30 }))), /0x30/);
  await assert.rejects(readLierdaFlashIdentity(lpcWire(() => { throw new Error('timeout'); })), /timeout/);
});

test('an identified Pro with no usable UID keeps its original backup and only retries in the same session', async t => {
  const { files, uid, reconnect, firmware, saveBackup } = setup(t);
  uid.fill(0xff);
  const session = await reconnect();
  t.after(() => session.close());
  assert.equal(session.lierdaModel, 'pro-pm');
  const lines = [];
  await assert.rejects(session.writeLierda(firmware, {
    saveBackup, log: line => lines.push(line),
    onProgress(_, step) { if (step === '写入 SPI1 界面资源') throw new Error('pause before write'); },
  }), /pause before write/);
  assert.ok(lines.some(line => line.includes('保持当前连接')));
  assert.equal(session.lierdaRecoveryPackageSha, createHash('sha256').update(firmware.bytes).digest('hex'));
  assert.equal(files.size, 1);
  assert.equal(await pmProRecoveryStore.hasPending(), false);
  uid[0] = 0x12; // Must not switch a live session from unidentified to a persistent ID.
  await assert.rejects(session.writeLierda(firmware, { saveBackup: assert.fail }), /唯一标识/);
  uid.fill(0xff);
  const result = await session.writeLierda(firmware, { saveBackup: assert.fail });
  assert.deepEqual(result.verifiedImages.map(image => image.role), ['EXT', 'APP']);
  assert.equal(files.size, 1);
});

test('PM Pro cannot start a cross-base reinstall without a usable Flash UID', async t => {
  const { files, flash, memory, external, pins, reconnect } = setup(t, Buffer.alloc(8, 0xff));
  const original = Buffer.concat([memory, external]);
  const target = makePmFixture(pmProFixtureProfile('December'), pins);
  const session = await reconnect();
  t.after(() => session.close());
  assert.equal(session.lierdaModel, 'pro-pm');
  await assert.rejects(session.writeLierda(target.firmware, {
    saveBackup: () => assert.fail('A rebuild without a persistent identity must stop before creating a backup'),
    allowReinstall: true,
  }),
    /唯一标识|续刷记录/);
  assert.deepEqual(flash.erased, []);
  assert.deepEqual(flash.written, []);
  assert.deepEqual(flash.externalWritten, []);
  assert.ok(original.equals(Buffer.concat([memory, external])));
  assert.equal(files.size, 0);
});

test('PM Pro cross-base reinstall writes nothing if its initial journal cannot be saved', async t => {
  const { files, uid, flash, memory, external, pins, reconnect, saveBackup } = setup(t);
  const identity = createHash('sha256').update(uid).digest('hex');
  const original = Buffer.concat([memory, external]);
  const target = makePmFixture(pmProFixtureProfile('December'), pins);
  const replace = pmProRecoveryStore.replace.bind(pmProRecoveryStore);
  let canSaveRecord = false;
  t.mock.method(pmProRecoveryStore, 'replace', async (id, before, after) => {
    if (!canSaveRecord && after?.stage === 'external') throw new Error('Journal storage unavailable');
    await replace(id, before, after);
  });
  const session = await reconnect();
  t.after(() => session.close());
  await assert.rejects(session.writeLierda(target.firmware, { saveBackup, allowReinstall: true }),
    /Journal storage unavailable/);
  assert.ok(session.canRetry);
  assert.equal(await pmProRecoveryStore.find(identity), null);
  assert.deepEqual(flash.erased, []);
  assert.deepEqual(flash.written, []);
  assert.deepEqual(flash.externalWritten, []);
  assert.ok(original.equals(Buffer.concat([memory, external])));
  assert.equal(files.size, 1);
  const [backup] = files.values();
  assert.ok(original.equals(new Uint8Array(await backup.arrayBuffer())));

  canSaveRecord = true;
  const result = await session.writeLierda(target.firmware, { saveBackup, allowReinstall: true });
  assert.deepEqual(result.verifiedImages.map(image => image.role), ['EXT', 'BL', 'AP', 'CP', 'APP']);
  assert.equal(await pmProRecoveryStore.find(identity), null);
});

test('an intact Pro cannot fall back if any device has a pending journal or its valid ID disappears', async t => {
  const { files, flash, uid, reconnect, firmware, saveBackup } = setup(t);
  const session = await reconnect();
  t.after(() => session.close());
  const originalId = Buffer.from(uid);
  uid.fill(0);
  const another = 'pm-pro-' + 'f'.repeat(64) + '.json';
  files.set(another, new Blob(['{']));
  await assert.rejects(session.writeLierda(firmware, { saveBackup: assert.fail }), /唯一标识/);
  files.delete(another);
  originalId.copy(uid);
  await assert.rejects(session.writeLierda(firmware, {
    saveBackup, onProgress(_, step) { if (step === '备份原始 Flash') throw new Error('backup interrupted'); },
  }), /backup interrupted/);
  uid.fill(0xff);
  await assert.rejects(session.writeLierda(firmware, { saveBackup: assert.fail }), /唯一标识/);
  assert.deepEqual(flash.erased, []);
  assert.deepEqual(flash.written, []);
  assert.deepEqual(flash.externalWritten, []);
  assert.equal(files.size, 0);
});

test('a port failure while reading a known Pro UID aborts before backup or programming', async t => {
  const { files, flash, reconnect, firmware } = setup(t);
  const session = await reconnect();
  t.after(() => session.close());
  const reply = flash.reply;
  flash.reply = frame => {
    if (frame[0] === 0x25) throw new Error('serial disconnected');
    return reply(frame);
  };
  await assert.rejects(session.writeLierda(firmware, { saveBackup: assert.fail }), /serial disconnected/);
  assert.equal(files.size, 0);
  assert.deepEqual(flash.externalWritten, []);
  assert.deepEqual(flash.erased, []);
});

test('an uncommitted empty journal does not block a new update, while nonempty damage does', async t => {
  const files = originStorage(t);
  const id = 'a'.repeat(64);
  const path = 'pm-pro-' + id + '.json';
  files.set(path, new Blob([]));
  assert.equal(await pmProRecoveryStore.hasPending(), false);
  assert.equal(await pmProRecoveryStore.find(id), null);
  const record = { identity: id, version: 1, stage: 'external',
    packageSha: 'b'.repeat(64), digest: 'c'.repeat(64), name: 'lierda-pro-pm-internal-spi1-20261127155538001-00112233.bin' };
  await pmProRecoveryStore.replace(id, null, record);
  assert.equal(await pmProRecoveryStore.hasPending(), true);
  assert.deepEqual(await pmProRecoveryStore.find(id), record);
  files.set(path, new Blob(['{']));
  await assert.rejects(pmProRecoveryStore.find(id), /续刷记录无效/);
});

test('cleanup failure permits reset; a complete PM Pro is rechecked without an erase and can start a new package', async t => {
  const { files, uid, flash, external, reconnect, saveBackup, firmware } = setup(t);
  const identity = createHash('sha256').update(uid).digest('hex');
  const replace = pmProRecoveryStore.replace.bind(pmProRecoveryStore);
  let rejectVerifiedMarker = true;
  t.mock.method(pmProRecoveryStore, 'replace', async (id, before, after) => {
    if (!after || (after.stage === 'verified' && rejectVerifiedMarker)) throw new Error('Storage unavailable');
    await replace(id, before, after);
  });
  const first = await reconnect();
  const messages = [];
  const success = await first.writeLierda(firmware, { saveBackup, log: line => messages.push(line) });
  assert.deepEqual(success.verifiedImages.map(i => i.role), ['EXT', 'APP']);
  assert.ok(messages.some(line => line.includes('续刷记录清理失败')));
  await first.reset();
  await first.close();
  const original = await pmProRecoveryStore.find(identity);
  assert.equal(original.stage, 'internal');
  const counts = () => [flash.erased.length, flash.written.length, flash.externalWritten.length];
  const written = counts();

  rejectVerifiedMarker = false;
  const again = await reconnect();
  const checked = await again.writeLierda(firmware, { saveBackup: assert.fail });
  assert.deepEqual(checked, success);
  assert.deepEqual(counts(), written);
  await again.reset();
  await again.close();
  const completed = await pmProRecoveryStore.find(identity);
  assert.equal(completed.stage, 'verified');
  assert.equal(await pmProRecoveryStore.hasPending(), false);

  external[external.length - 1] ^= 1;
  const changed = await reconnect();
  await assert.rejects(changed.writeLierda(firmware, {
    saveBackup: () => { throw new Error('Fresh backup required before restoring SPI1'); },
  }), /Fresh backup required/);
  assert.deepEqual(counts(), written);
  await changed.close();

  const next = await reconnect();
  t.after(() => next.close());
  const other = Buffer.from(firmware.bytes);
  other[50] ^= 1;
  await assert.rejects(next.writeLierda({ ...firmware, bytes: other, sha256: undefined }, {
    saveBackup,
    onProgress(_, step) { if (step === '写入 SPI1 界面资源') throw new Error('Stopped before new write'); },
  }), /Stopped before new write/);
  const pending = await pmProRecoveryStore.find(identity);
  assert.equal(pending.stage, 'external');
  assert.notEqual(pending.name, original.name);
  assert.notEqual(pending.packageSha, original.packageSha);
  assert.ok(files.has(original.name));
  assert.deepEqual(counts(), written);
});

test('a partial PM Pro APP on the compact Lite partition resumes only as the original Pro', async t => {
  const { pins, flash, memory, reconnect, saveBackup } = setup(t);
  const pro = getLierdaHardwareProfile('pro-pm');
  const installed = Buffer.from(memory);
  const { fsStart, fsSize, capacity } = getLierdaHardwareProfile('lite').app;
  const compact = { ...pro, app: { ...pro.app, fsStart, fsSize, capacity } };
  const next = makePmFixture(compact, pins);
  const first = await reconnect();
  const reply = flash.reply;
  flash.reply = frame => {
    if (frame[2] === 0x4c && frame[0] === 0x42 && frame.readUInt32LE(8) === 0x464c5849) {
      // Model the first APP sector surviving a power loss before its product identity.
      next.app.copy(memory, compact.app.address, 0, 0x1000);
      flash.reply = reply;
      throw new Error('Power loss in the first APP block');
    }
    return reply(frame);
  };
  await assert.rejects(first.writeLierda(next.firmware, { saveBackup, allowReinstall: true }), /Power loss/);
  await first.close();
  assert.equal(memory.readUInt32LE(compact.app.address + 16), fsStart);
  assert.equal(memory[compact.app.address + 0x3000], 0xff);
  const writes = () => [flash.erased.length, flash.written.length, flash.externalWritten.length];
  const before = writes();
  const fresh = await connectLierda(downloadPort(null, { flash }), { recovery: { hasPending: async () => false } });
  try {
    assert.equal(fresh.lierdaModel, null, 'a new origin cannot infer Lite from a partial compact Pro APP');
    await assert.rejects(fresh.writeLierda(next.firmware, { allowReinstall: true, saveBackup: assert.fail }));
    assert.deepEqual(writes(), before);
  } finally { await fresh.close(); }
  const resumed = await reconnect();
  t.after(() => resumed.close());
  assert.equal(resumed.lierdaModel, 'pro-pm', resumed.lierdaCompatibilityIssue);
  assert.ok(resumed.lierdaRecoveryPackageSha);
  const lite = makePmFixture(getLierdaHardwareProfile('lite'), pins);
  await assert.rejects(resumed.writeLierda(lite.firmware, { saveBackup: assert.fail }), /板型不匹配/);
  const result = await resumed.writeLierda(next.firmware, { allowReinstall: true, saveBackup: assert.fail });
  assert.deepEqual(result.verifiedImages.map(image => image.role), ['EXT', 'APP']);
  const fsEnd = fsStart + fsSize;
  assert.ok(flash.erased.length > 0);
  assert.ok(flash.erased.every(offset => offset >= compact.app.address && offset < fsEnd));
  assert.ok(installed.subarray(0, compact.app.address).equals(memory.subarray(0, compact.app.address)));
  assert.ok(installed.subarray(fsEnd).equals(memory.subarray(fsEnd)));
  assert.ok(memory.subarray(fsStart, fsEnd).every(byte => byte === 0xff));
});

test('Mac internal journal keeps the original backup and rejects a changed or forged record', async t => {
  const files = originStorage(t);
  const store = macInternalRecoveryStore;
  const bytes = Buffer.alloc(0x400000, 0x65);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const { name } = await persistLierdaFlashBackup(bytes, digest, 'lite');
  const identity = 'a'.repeat(64);
  const record = { version: 1, identity, scope: 'app', model: 'lite', name, digest, packageSha: 'b'.repeat(64) };
  const file = 'mac-internal-' + identity + '.json';
  files.set(file, new Blob([]));
  assert.equal(await store.find(identity), null);
  await store.save(record);
  assert.ok(await store.hasPending());
  assert.equal(await pmProRecoveryStore.hasPending(), false);
  assert.equal(await store.find('c'.repeat(64)), null);
  await assert.rejects(store.save({ ...record, scope: 'base' }));
  assert.deepEqual(await store.find(identity), record);
  assert.ok(bytes.equals((await store.load(record)).bytes));
  await assert.rejects(store.clear({ ...record, scope: 'base' }));
  const original = files.get(name);
  files.set(name, new Blob([Buffer.alloc(bytes.length)]));
  await assert.rejects(store.load(record));
  files.set(name, original);
  for (const fields of [{ name: '../original.bin' }, { model: 'pro-f9' }, { digest: null }, { scope: 'force' }]) {
    files.set(file, new Blob([JSON.stringify({ ...record, ...fields })]));
    await assert.rejects(store.find(identity));
    await assert.rejects(store.load(record));
  }
  files.set(file, new Blob([JSON.stringify(record)]));
  await store.clear(record);
  assert.equal(await store.hasPending(), false);
  assert.equal(files.get(name), original);
});
